#!/usr/bin/env tsx

import { readFileSync, existsSync } from "fs";
import { ArgumentParser } from "argparse";
import {
  LambdaClient,
  GetFunctionCommand,
  GetFunctionConfigurationCommand,
  CreateFunctionCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  Runtime,
  GetFunctionConfigurationCommandOutput,
  ResourceNotFoundException,
  ResourceConflictException,
  UpdateFunctionConfigurationCommandInput,
  DeleteFunctionCommand,
  Architecture,
  PublishVersionCommand,
  FunctionVersionLatestPublished,
  LastUpdateStatus,
  State,
  LastUpdateStatusReasonCode,
  PutFunctionScalingConfigCommand,
  PutRuntimeManagementConfigCommand,
  UpdateRuntimeOn,
  CreateFunctionCommandInput,
} from "@aws-sdk/client-lambda";
import { ExamplesWithConfig } from "../src/types";
import catalog from "@aws/durable-execution-sdk-js-examples/catalog";
import {
  CreateLogGroupCommand,
  CloudWatchLogsClient,
  PutRetentionPolicyCommand,
  ResourceAlreadyExistsException,
} from "@aws-sdk/client-cloudwatch-logs";

const DEBUG = false;
const INTEGRATION_TEST_LOG_RETENTION_DAYS = 7;

// TEMPORARY WORKAROUND — pin the Managed Instances runtime.
//
// The managed-instances durable runtime nodejs:24.DurableFunction.v33 has no outbound
// network connectivity from the execution sandbox: DNS resolves, but TCP/TLS to every AWS
// service endpoint (lambda, sqs, sts) black-holes. The durable SDK's first checkpoint
// therefore never returns — `client.send(CheckpointDurableExecutionCommand)` neither
// resolves nor rejects — and the execution dies at its ExecutionTimeout. This surfaces as
// `capacity-provider-tests` failing with `getOperations()` returning [].
//
// Runtime v29 is unaffected. Pinning it restores connectivity (verified in us-west-2:
// TCP to the Lambda endpoint 1ms, checkpoint round trip 102ms, execution succeeds in ~1s).
// Only functions on a capacity provider are affected; on-demand functions are fine.
//
// Remove this block, and the PutRuntimeManagementConfig call below, once Lambda ships a
// fixed managed-instances runtime. Pinning opts these functions out of automatic runtime
// patching, so it must not outlive the underlying fix.
const PINNED_CAPACITY_PROVIDER_RUNTIME_ARNS: Record<string, string> = {
  "us-west-2":
    "arn:aws:lambda:us-west-2::runtime:33c885f25b2bbcf5fe2728c23ed25a2d438e49c5d08c29476328b3a18e0ca9d1",
};

// Types
interface EnvironmentVariables {
  AWS_ACCOUNT_ID: string;
  AWS_REGION: string;
  CAPACITY_PROVIDER_ARN: string;
  LAMBDA_EXECUTION_ROLE_ARN: string;
  GITHUB_ACTIONS?: string;
  GITHUB_ENV?: string;
  LAMBDA_ENDPOINT?: string;
}

// Configuration and validation
function parseArgs(): {
  example: string;
  functionName: string;
  runtime?: string;
  useCapacityProvider: boolean;
} {
  const parser = new ArgumentParser({
    description: "Deploy Lambda function with AWS Durable Execution SDK",
    add_help: true,
  });

  parser.add_argument("example", {
    help: "Example name to deploy (e.g., hello-world)",
  });

  parser.add_argument("function_name", {
    nargs: "?",
    help: "Custom function name (defaults to example name)",
  });

  parser.add_argument("--runtime", {
    choices: ["20.x", "22.x", "24.x"],
    help: "Lambda nodejs runtime version (default: 24.x)",
  });

  parser.add_argument("--use-capacity-provider", {
    action: "store_true",
    help: "Deploy function with capacity provider configuration",
  });

  const args = parser.parse_args();

  return {
    example: args.example,
    functionName: args.function_name || args.example,
    runtime: args.runtime,
    useCapacityProvider: args.use_capacity_provider,
  };
}

function loadEnvironmentVariables(): EnvironmentVariables {
  // Validate required environment variables
  const requiredVars = [
    "AWS_ACCOUNT_ID",
    "AWS_REGION",
    "LAMBDA_EXECUTION_ROLE_ARN",
  ];
  const missingVars = requiredVars.filter((varName) => !process.env[varName]);

  if (missingVars.length > 0) {
    console.error(
      `Missing required environment variables: ${missingVars.join(", ")}`,
    );
    process.exit(1);
  }

  return {
    AWS_ACCOUNT_ID: process.env.AWS_ACCOUNT_ID!,
    AWS_REGION: process.env.AWS_REGION!,
    CAPACITY_PROVIDER_ARN: process.env.CAPACITY_PROVIDER_ARN!,
    LAMBDA_EXECUTION_ROLE_ARN: process.env.LAMBDA_EXECUTION_ROLE_ARN!,
    LAMBDA_ENDPOINT: process.env.LAMBDA_ENDPOINT,
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
    GITHUB_ENV: process.env.GITHUB_ENV,
  };
}

function loadExampleConfiguration(exampleName: string): ExamplesWithConfig {
  const targetHandler = `${exampleName}.handler`;
  const exampleConfig = catalog.find(
    (example) => example.handler === targetHandler,
  );

  if (!exampleConfig) {
    console.error(
      `Error: Example with handler '${targetHandler}' not found in catalog`,
    );
    console.error("Available handlers:");
    catalog.forEach((example) => {
      console.error(`  ${example.handler}`);
    });
    process.exit(1);
  }

  return exampleConfig;
}

function validateZipFile(exampleName: string): void {
  const zipFile = `${exampleName}.zip`;
  if (!existsSync(zipFile)) {
    console.error(
      `Error: ${zipFile} not found. Please build and package first.`,
    );
    console.error(`Run: npm run build && npm run package -- ${exampleName}`);
    process.exit(1);
  }
}

function mapRuntimeToEnum(runtimeString?: string): Runtime {
  if (!runtimeString) {
    return Runtime.nodejs22x; // Default runtime
  }

  switch (runtimeString) {
    case "20.x":
      return Runtime.nodejs20x;
    case "22.x":
      return Runtime.nodejs22x;
    case "24.x":
      return "nodejs24.x" as Runtime;
    case "26.x":
      return "nodejs26.x" as Runtime;
    default:
      console.error(`Invalid runtime: ${runtimeString}`);
      console.error("Available runtimes: 20x, 22x, 24x, 26x");
      process.exit(1);
  }
}

// Lambda operations
async function checkFunctionExists(
  lambdaClient: LambdaClient,
  functionName: string,
): Promise<boolean> {
  try {
    await retryOnConflict(() =>
      lambdaClient.send(new GetFunctionCommand({ FunctionName: functionName })),
    );
    return true;
  } catch (error: unknown) {
    if (error instanceof ResourceNotFoundException) {
      return false;
    }
    throw error;
  }
}

/**
 * Detects Lambda control-plane throttling (TooManyRequestsException / HTTP 429,
 * e.g. CallerRateLimitExceeded). The exception is not exported as a class by
 * @aws-sdk/client-lambda, so match on the error name / status code instead.
 */
function isThrottlingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const e = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === "TooManyRequestsException" || e.$metadata?.httpStatusCode === 429
  );
}

/**
 * Retries an operation on transient Lambda control-plane errors:
 * - ResourceConflictException: another update is in progress; clears quickly,
 *   so retry with a short fixed delay.
 * - TooManyRequestsException (429): the account exceeded its control-plane API
 *   rate. Bulk-deploying ~100+ functions across parallel runtime jobs can trip
 *   this, so back off exponentially (with jitter) to let the limit recover.
 */
async function retryOnConflict<T>(
  operation: () => Promise<T>,
  maxRetries: number = 10,
): Promise<T> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error: unknown) {
      const isConflict = error instanceof ResourceConflictException;
      const isThrottle = isThrottlingError(error);
      if ((isConflict || isThrottle) && attempt < maxRetries - 1) {
        // Conflicts clear quickly; throttles need exponential backoff so the
        // per-account control-plane rate limit has time to recover.
        const baseDelayMs = isThrottle
          ? Math.min(1000 * 2 ** attempt, 20000)
          : 1000;
        const delayMs = baseDelayMs + Math.floor(Math.random() * 250);
        const label = isThrottle
          ? "TooManyRequestsException (throttled)"
          : "ResourceConflictException";
        console.warn(
          `${label} encountered: ${(error as Error).message}. ` +
            `Retrying ${attempt + 1}/${maxRetries} attempts in ${delayMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Max retries exceeded");
}

async function readBeforeDeadline<T>(
  operation: (abortSignal: AbortSignal) => Promise<T>,
  deadline: number,
  timeoutError: unknown,
): Promise<T> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) throw timeoutError;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Settle the deadline first so an SDK AbortError cannot replace the
        // last transient failure. Race also bounds clients that ignore abort.
        reject(timeoutError);
        controller.abort(timeoutError);
      }, Math.ceil(remainingMs));
    });
    const result = await Promise.race([operation(controller.signal), timeout]);
    // A blocked event loop can deliver a late response before the timer runs.
    if (performance.now() >= deadline) {
      controller.abort(timeoutError);
      throw timeoutError;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function runWithRetry<T>(
  operation: (abortSignal: AbortSignal) => Promise<T>,
  checkOperationResult: (result: T) => {
    shouldRetry?: boolean;
    reason: string;
  },
  maxAttempts: number,
) {
  // Each raw read consumes one attempt, whether it returns Pending or throws.
  // Preserve the one-second polling window as a deadline shared by reads and
  // backoff. A successful Pending read must not start a new retry budget.
  const pollIntervalMs = 1000;
  const deadline = performance.now() + maxAttempts * pollIntervalMs;
  let consecutiveErrors = 0;
  let lastError: unknown;
  for (
    let attempt = 0;
    attempt < maxAttempts && performance.now() < deadline;
    attempt++
  ) {
    let delayMs = pollIntervalMs;
    let reason: string;
    try {
      const result = await readBeforeDeadline(
        operation,
        deadline,
        lastError ?? new Error("Max retries exceeded"),
      );
      const operationResult = checkOperationResult(result);
      if (!operationResult.shouldRetry) {
        console.log(`Stopped retrying. Reason: ${operationResult.reason}`);
        return result;
      }
      reason = operationResult.reason;
      consecutiveErrors = 0;
      lastError = undefined;
    } catch (error: unknown) {
      const isThrottle = isThrottlingError(error);
      if (!(error instanceof ResourceConflictException) && !isThrottle) {
        throw error;
      }
      lastError = error;
      const baseDelayMs = isThrottle
        ? Math.min(1000 * 2 ** consecutiveErrors, 20000)
        : pollIntervalMs;
      consecutiveErrors++;
      delayMs = baseDelayMs + Math.floor(Math.random() * 250);
      reason = `Transient Lambda control-plane error: ${(error as Error).message}`;
    }
    const remainingMs = deadline - performance.now();
    if (attempt === maxAttempts - 1 || remainingMs <= 0) break;
    console.log(`Retrying: ${reason}. ${attempt + 1}/${maxAttempts} attempts`);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(delayMs, remainingMs)),
    );
  }
  throw lastError ?? new Error("Max retries exceeded");
}

async function getCurrentConfiguration(
  lambdaClient: LambdaClient,
  functionName: string,
  abortSignal?: AbortSignal,
): Promise<GetFunctionConfigurationCommandOutput> {
  const command = new GetFunctionConfigurationCommand({
    FunctionName: functionName,
  });
  // Reads inside a deployment phase or poll share that phase's retry budget.
  return lambdaClient.send(command, { abortSignal });
}

async function getCurrentConfigurationWithRetry(
  lambdaClient: LambdaClient,
  functionName: string,
): Promise<GetFunctionConfigurationCommandOutput> {
  // The standalone initial inspection has no phase or polling retry budget.
  return retryOnConflict(() =>
    getCurrentConfiguration(lambdaClient, functionName),
  );
}

async function ensureLogGroupRetention(functionName: string): Promise<void> {
  const logGroupName = `/aws/lambda/${functionName}`;
  const cwlClient = new CloudWatchLogsClient();
  try {
    console.log(`Ensuring log group ${logGroupName} exists`);
    await cwlClient.send(
      new CreateLogGroupCommand({
        logGroupName,
      }),
    );
  } catch (err) {
    if (!(err instanceof ResourceAlreadyExistsException)) {
      throw err;
    }
  }

  await cwlClient.send(
    new PutRetentionPolicyCommand({
      logGroupName,
      retentionInDays: INTEGRATION_TEST_LOG_RETENTION_DAYS,
    }),
  );
}

/**
 * TEMPORARY WORKAROUND. Pins the runtime version for a function that
 * runs on a Managed Instances capacity provider, so it does not pick up the broken
 * nodejs:24.DurableFunction.v33 runtime. See PINNED_CAPACITY_PROVIDER_RUNTIME_ARNS.
 *
 * No-op in regions without a known-good pinned ARN — runtime ARNs are region-scoped, and
 * only us-west-2 has been verified. Failures are logged but not fatal: an unpinned function
 * still deploys, and failing the deploy here would be worse than letting the test report
 * the real symptom.
 */
async function pinCapacityProviderRuntime(
  lambdaClient: LambdaClient,
  functionName: string,
  region: string,
): Promise<void> {
  const runtimeVersionArn = PINNED_CAPACITY_PROVIDER_RUNTIME_ARNS[region];
  if (!runtimeVersionArn) {
    console.log(
      `No pinned Managed Instances runtime configured for ${region}; using the default runtime`,
    );
    return;
  }

  console.log(`Pinning Managed Instances runtime to ${runtimeVersionArn}`);
  try {
    // PutRuntimeManagementConfig rejects a function that is still Pending/Creating with
    // ResourceConflictException, and CreateFunction returns well before a capacity-provider
    // function reaches Active (typically 90s+, since Lambda launches three instances for AZ
    // resiliency first). Retry on conflict with the same budget the publish call below uses.
    await retryOnConflict(
      () =>
        lambdaClient.send(
          new PutRuntimeManagementConfigCommand({
            FunctionName: functionName,
            UpdateRuntimeOn: UpdateRuntimeOn.Manual,
            RuntimeVersionArn: runtimeVersionArn,
          }),
        ),
      180,
    );
    console.log("Runtime pinned successfully");

    // PutRuntimeManagementConfig starts an update. Publishing while that update is in
    // flight fails with "An update is in progress for resource ...". Wait for the
    // function to settle before entering the separate publication phase.
    await runWithRetry(
      (abortSignal) =>
        getCurrentConfiguration(lambdaClient, functionName, abortSignal),
      (config) => {
        if (
          config.LastUpdateStatus === LastUpdateStatus.Failed ||
          config.State === State.Failed
        ) {
          throw new Error(
            `Function ${functionName} failed to settle after pinning the runtime. ` +
              `${config.LastUpdateStatusReason ?? config.StateReason}`,
          );
        }
        if (config.LastUpdateStatus === LastUpdateStatus.InProgress) {
          return {
            shouldRetry: true,
            reason: `Runtime pin update is ${config.LastUpdateStatus}`,
          };
        }
        return { shouldRetry: false, reason: "Runtime pin update completed" };
      },
      300,
    );
  } catch (error) {
    console.error(
      `Failed to pin Managed Instances runtime for ${functionName}:`,
      error,
    );
  }
}

async function createFunction(
  lambdaClient: LambdaClient,
  functionName: string,
  exampleConfig: ExamplesWithConfig,
  zipFile: string,
  env: EnvironmentVariables,
  useCapacityProvider: boolean,
  runtime?: Runtime,
): Promise<void> {
  console.log(
    `Deploying function: ${functionName} (creating new) with runtime: ${runtime}`,
  );

  const zipBuffer = readFileSync(zipFile);

  const roleArn = env.LAMBDA_EXECUTION_ROLE_ARN;

  const logGroupName = `/aws/lambda/${functionName}`;
  await ensureLogGroupRetention(functionName);

  // Determine environment variables
  const envVars: Record<string, string> | undefined = env.LAMBDA_ENDPOINT
    ? { AWS_ENDPOINT_URL_LAMBDA: env.LAMBDA_ENDPOINT }
    : undefined;

  const createParams: CreateFunctionCommandInput = {
    FunctionName: functionName,
    Runtime: runtime,
    Role: roleArn,
    Handler: exampleConfig.handler,
    Description: exampleConfig.description,
    Code: { ZipFile: zipBuffer },
    DurableConfig: exampleConfig.durableConfig
      ? {
          RetentionPeriodInDays:
            exampleConfig.durableConfig.RetentionPeriodInDays,
          ExecutionTimeout: exampleConfig.durableConfig.ExecutionTimeout,
        }
      : undefined,
    Timeout: exampleConfig.lambdaTimeoutSeconds ?? 60,
    MemorySize: useCapacityProvider ? 2048 : 128,
    Environment: {
      Variables: envVars,
    },
    Architectures: useCapacityProvider ? [Architecture.arm64] : undefined,
    CapacityProviderConfig:
      useCapacityProvider && exampleConfig.capacityProviderConfig
        ? {
            LambdaManagedInstancesCapacityProviderConfig: {
              CapacityProviderArn: env.CAPACITY_PROVIDER_ARN,
              ...exampleConfig.capacityProviderConfig,
            },
          }
        : undefined,
    LoggingConfig: {
      LogGroup: logGroupName,
    },
    TenancyConfig: exampleConfig.handler.includes("tenant-target")
      ? { TenantIsolationMode: "PER_TENANT" }
      : undefined,
  };

  const command = new CreateFunctionCommand(createParams);
  await lambdaClient.send(command);
  console.log("Function created successfully");
}

async function updateFunction(
  lambdaClient: LambdaClient,
  functionName: string,
  exampleConfig: ExamplesWithConfig,
  zipFile: string,
  env: EnvironmentVariables,
  currentConfig: GetFunctionConfigurationCommandOutput,
  useCapacityProvider: boolean,
  runtime?: Runtime,
): Promise<void> {
  console.log(`Deploying function: ${functionName} (updating existing)`);
  await ensureLogGroupRetention(functionName);

  const currentRetention = currentConfig.DurableConfig?.RetentionPeriodInDays;
  const currentTimeout = currentConfig.DurableConfig?.ExecutionTimeout;
  const targetRetention = exampleConfig.durableConfig?.RetentionPeriodInDays;
  const targetTimeout = exampleConfig.durableConfig?.ExecutionTimeout;

  console.log("Function exists with current DurableConfig:");
  console.log(`  Current Retention: ${currentRetention} days`);
  console.log(`  Current Timeout: ${currentTimeout} seconds`);
  console.log(`  Target Retention: ${targetRetention} days`);
  console.log(`  Target Timeout: ${targetTimeout} seconds`);

  // Update function code
  console.log("Updating function code...");
  const zipBuffer = readFileSync(zipFile);
  const updateCodeCommand = new UpdateFunctionCodeCommand({
    FunctionName: functionName,
    ZipFile: zipBuffer,
  });
  await lambdaClient.send(updateCodeCommand);

  // Update environment variables
  console.log("Updating environment variables...");
  const updateEnvParams: UpdateFunctionConfigurationCommandInput = {
    FunctionName: functionName,
    Runtime: runtime,
    Role: env.LAMBDA_EXECUTION_ROLE_ARN,
    Timeout: exampleConfig.lambdaTimeoutSeconds ?? 60,
    Environment: {
      Variables: env.LAMBDA_ENDPOINT
        ? { AWS_ENDPOINT_URL_LAMBDA: env.LAMBDA_ENDPOINT }
        : undefined,
    },
    CapacityProviderConfig:
      useCapacityProvider && exampleConfig.capacityProviderConfig
        ? {
            LambdaManagedInstancesCapacityProviderConfig: {
              CapacityProviderArn: env.CAPACITY_PROVIDER_ARN,
              ...exampleConfig.capacityProviderConfig,
            },
          }
        : undefined,
    TenancyConfig: exampleConfig.handler.includes("tenant-target")
      ? { TenantIsolationMode: "PER_TENANT" }
      : undefined,
  };

  // Check if DurableConfig needs updating
  if (
    currentRetention !== targetRetention ||
    currentTimeout !== targetTimeout
  ) {
    console.log("DurableConfig differs, updating configuration...");
    updateEnvParams.DurableConfig = {
      RetentionPeriodInDays: targetRetention,
      ExecutionTimeout: targetTimeout,
    };
  } else {
    console.log("DurableConfig is up to date");
  }

  const updateEnvCommand = new UpdateFunctionConfigurationCommand(
    updateEnvParams,
  );
  await retryOnConflict(() => lambdaClient.send(updateEnvCommand));
}

async function showFinalConfiguration(
  lambdaClient: LambdaClient,
  functionName: string,
): Promise<void> {
  console.log("Function configuration:");
  const command = new GetFunctionConfigurationCommand({
    FunctionName: functionName,
  });
  const result = await lambdaClient.send(command);
  console.log(JSON.stringify(result, null, 2));
}

// Main function
export async function main(): Promise<void> {
  try {
    // Parse arguments and load configuration
    const { example, functionName, runtime, useCapacityProvider } = parseArgs();
    const env = loadEnvironmentVariables();
    const exampleConfig = loadExampleConfiguration(example);

    // Validate capacity provider flag against example configuration
    if (useCapacityProvider) {
      if (!exampleConfig.capacityProviderConfig) {
        console.error(
          `Error: --use-capacity-provider flag specified but example '${example}' has no capacityProviderConfig defined`,
        );
        process.exit(1);
      }

      if (!process.env.CAPACITY_PROVIDER_ARN) {
        console.error(
          `Error: --use-capacity-provider flag specified but no CAPACITY_PROVIDER_ARN env variable is set`,
        );
        process.exit(1);
      }
    }

    console.log("Found example configuration:");
    console.log(`  Name: ${exampleConfig.name}`);
    console.log(`  Function Name: ${functionName}`);
    console.log(`  Handler: ${exampleConfig.handler}`);
    console.log(`  Description: ${exampleConfig.description}`);
    if (runtime) {
      console.log(`  Runtime: ${runtime}`);
    }
    console.log(
      `  Retention: ${exampleConfig.durableConfig?.RetentionPeriodInDays} days`,
    );
    console.log(
      `  Timeout: ${exampleConfig.durableConfig?.ExecutionTimeout} seconds`,
    );
    console.log(
      `  Capacity Provider Enabled: ${!!exampleConfig.capacityProviderConfig}`,
    );
    console.log(`  Durability Enabled: ${!!exampleConfig.durableConfig}`);

    // Validate zip file exists
    validateZipFile(example);

    // Initialize Lambda client
    const lambdaClient = new LambdaClient({
      region: env.AWS_REGION,
      endpoint: env.LAMBDA_ENDPOINT,
    });

    console.log("Checking if function exists...");
    let functionExists = await checkFunctionExists(lambdaClient, functionName);
    let currentConfig: GetFunctionConfigurationCommandOutput;

    const zipFile = `${example}.zip`;
    const selectedRuntime = mapRuntimeToEnum(runtime);

    // Handle function deletion if configuration changes require it (outside retry logic)
    if (functionExists) {
      currentConfig = await getCurrentConfigurationWithRetry(
        lambdaClient,
        functionName,
      );
      if (!!currentConfig.DurableConfig !== !!exampleConfig.durableConfig) {
        console.log("Deleting function since durability changed");
        functionExists = false;
      }
      if (!!currentConfig.CapacityProviderConfig !== useCapacityProvider) {
        console.log("Deleting function since capacity provider changed");
        functionExists = false;
      }

      // Check if tenancy configuration needs to change
      const needsTenancy = exampleConfig.handler.includes("tenant-target");
      const hasTenancy = !!currentConfig.TenancyConfig;
      if (needsTenancy !== hasTenancy) {
        console.log("Deleting function since tenancy configuration changed");
        functionExists = false;
      }

      if (!functionExists) {
        await lambdaClient.send(
          new DeleteFunctionCommand({
            FunctionName: functionName,
          }),
        );
        // Wait for function to be fully deleted
        console.log("Waiting for function deletion to complete...");
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }

    // Handle function update or creation with retry logic
    await retryOnConflict(
      async () => {
        if (functionExists) {
          // A previous attempt may have created the function or failed while
          // loading its configuration. Never reuse an absent or stale snapshot.
          currentConfig = await getCurrentConfiguration(
            lambdaClient,
            functionName,
          );
          await updateFunction(
            lambdaClient,
            functionName,
            exampleConfig,
            zipFile,
            env,
            currentConfig,
            useCapacityProvider,
            selectedRuntime,
          );
        } else {
          console.log("Function does not exist");
          try {
            await createFunction(
              lambdaClient,
              functionName,
              exampleConfig,
              zipFile,
              env,
              useCapacityProvider,
              selectedRuntime,
            );
            functionExists = true;
          } catch (error: unknown) {
            // The function can appear mid-deploy (a cancelled run's cleanup or a
            // racing run). Switch to update instead of retrying create.
            if (error instanceof ResourceConflictException) {
              console.log(
                "Function already exists (created concurrently); switching to update",
              );
              // Record existence before reading so a throttled read retries
              // the update path with fresh configuration.
              functionExists = true;
              currentConfig = await getCurrentConfiguration(
                lambdaClient,
                functionName,
              );
              await updateFunction(
                lambdaClient,
                functionName,
                exampleConfig,
                zipFile,
                env,
                currentConfig,
                useCapacityProvider,
                selectedRuntime,
              );
            } else {
              throw error;
            }
          }
        }
      },
      useCapacityProvider ? 120 : undefined,
    );

    // Completed create/update work must not be replayed when a later phase
    // exhausts its own bounded retries.
    if (useCapacityProvider) {
      // Must happen before PublishVersion: the published version snapshots the
      // function's runtime management config, so pinning afterwards has no effect on
      // the version that actually serves invocations.
      await pinCapacityProviderRuntime(
        lambdaClient,
        functionName,
        env.AWS_REGION,
      );

      // A publish starts 3 execution environments before the version is
      // Active, unless $LATEST.PUBLISHED already has a scaling config. Set
      // it first, so the publish does not wait for those environments.
      try {
        await retryOnConflict(() =>
          lambdaClient.send(
            new PutFunctionScalingConfigCommand({
              FunctionName: functionName,
              Qualifier: "$LATEST.PUBLISHED",
              FunctionScalingConfig: {
                MinExecutionEnvironments: 0,
                MaxExecutionEnvironments: 1,
              },
            }),
          ),
        );
        console.log("Set scaling config before publish");
      } catch (error) {
        console.log(
          `Could not set scaling config before publish: ${(error as Error).name}: ${(error as Error).message}`,
        );
      }

      for (let attempts = 1; attempts <= 2; attempts++) {
        console.log(
          "Publishing LATEST_PUBLISHED for function with capacity provider",
        );
        try {
          await retryOnConflict(
            () =>
              lambdaClient.send(
                new PublishVersionCommand({
                  FunctionName: functionName,
                  PublishTo: FunctionVersionLatestPublished.LATEST_PUBLISHED,
                }),
              ),
            180,
          );
        } catch (err) {
          throw new Error("Timed out publishing LATEST_PUBLISHED version", {
            cause: err,
          });
        }

        try {
          console.log("Waiting for function to enter active state");
          const qualifier = "$LATEST.PUBLISHED";
          const functionWithQualifier = `${functionName}:${qualifier}`;

          const result = await runWithRetry(
            async (abortSignal) => {
              return getCurrentConfiguration(
                lambdaClient,
                functionWithQualifier,
                abortSignal,
              );
            },
            (currentConfiguration) => {
              if (
                currentConfiguration.LastUpdateStatus ===
                  LastUpdateStatus.Failed ||
                currentConfiguration.State === State.Failed
              ) {
                if (
                  currentConfiguration.LastUpdateStatusReasonCode ===
                  LastUpdateStatusReasonCode.CapacityProviderScalingLimitExceeded
                ) {
                  return {
                    shouldRetry: false,
                    reason: `Capacity provider limit exceeded.`,
                  };
                }

                throw new Error(
                  `Function ${functionWithQualifier} failed to enter successful state. ${currentConfiguration.LastUpdateStatusReason ?? currentConfiguration.StateReason}`,
                );
              }

              if (
                currentConfiguration.State !== State.Active ||
                currentConfiguration.LastUpdateStatus ===
                  LastUpdateStatus.InProgress
              ) {
                return {
                  shouldRetry: true,
                  reason: `Function update status is currently ${currentConfiguration.LastUpdateStatus ?? currentConfiguration.State}`,
                };
              }

              return {
                shouldRetry: false,
                reason: "Function is now active",
              };
            },
            900,
          );

          if (
            result.LastUpdateStatusReasonCode !==
            LastUpdateStatusReasonCode.CapacityProviderScalingLimitExceeded
          ) {
            console.log("Setting function scaling config");
            // Minimum 0 lets Lambda scale the function to zero when it is idle.
            // So an idle PR function holds no capacity on the shared provider.
            await retryOnConflict(() =>
              lambdaClient.send(
                new PutFunctionScalingConfigCommand({
                  FunctionName: functionName,
                  Qualifier: qualifier,
                  FunctionScalingConfig: {
                    MinExecutionEnvironments: 0,
                    MaxExecutionEnvironments: 1,
                  },
                }),
              ),
            );
            break;
          }

          console.log(
            "Deleting function version and retrying since capacity limit exceeded",
          );
          // If the capacity provider limit exceeded, we should delete the version and retry once.
          // It's possible for a failed version to take up capacity.
          await retryOnConflict(() =>
            lambdaClient.send(
              new DeleteFunctionCommand({
                FunctionName: functionWithQualifier,
              }),
            ),
          );

          console.log("Waiting for function to be deleted");
          await runWithRetry(
            async (abortSignal) => {
              try {
                await getCurrentConfiguration(
                  lambdaClient,
                  functionWithQualifier,
                  abortSignal,
                );
                return true;
              } catch (err) {
                if (err instanceof ResourceNotFoundException) {
                  return false;
                }
                throw err;
              }
            },
            (exists) => {
              if (exists) {
                return {
                  shouldRetry: true,
                  reason: "Function still exists",
                };
              }

              return {
                shouldRetry: false,
                reason: "Function deleted successfully",
              };
            },
            120,
          );
          if (attempts === 2) {
            throw new Error(
              `Function ${functionWithQualifier} exceeded capacity after two publication attempts: ` +
                (result.LastUpdateStatusReason ??
                  result.StateReason ??
                  "CapacityProviderScalingLimitExceeded"),
            );
          }
        } catch (err) {
          if (err instanceof ResourceConflictException) {
            throw new Error(
              "Timed out waiting for function to enter active state",
              {
                cause: err,
              },
            );
          }
          throw err;
        }
      }
    }

    console.log(`Successfully deployed function: ${functionName}`);

    if (DEBUG) {
      // Show final configuration
      await showFinalConfiguration(lambdaClient, functionName);
    }

    console.log("Deployment completed successfully!");
  } catch (error) {
    console.error("Deployment failed:", error);
    process.exit(1);
  }
}

// Run the script
if (require.main === module) {
  // main() catches every error and exits with code 1, so it does not reject.
  void main();
}
