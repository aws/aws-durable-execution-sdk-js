const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const handlerFile = process.argv[2];
if (!handlerFile) {
  console.error("Usage: node package.js <handler-file>");
  process.exit(1);
}
if (path.basename(handlerFile) !== handlerFile) {
  console.error("Error: <handler-file> must be a file name, not a path");
  process.exit(1);
}

// Extract just the file name without .handler suffix
const fileName = handlerFile.replace(".handler", "");

console.log(`Packaging ${fileName}...`);

// One directory per handler, so several handlers can be packaged at once.
const tempDir = path.resolve(__dirname, `../temp-package-${fileName}`);

// Clean up any existing temp directory
if (fs.existsSync(tempDir)) {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

// Create temp directory
fs.mkdirSync(tempDir);

// Copy JS file
fs.copyFileSync(
  path.join("dist", fileName + ".js"),
  path.join(tempDir, fileName + ".js"),
);

// Copy dependencies
fs.copyFileSync(
  path.join("dist", "vendors.js"),
  path.join(tempDir, "vendors.js"),
);

// Copy source map if exists
try {
  fs.copyFileSync(
    path.join("dist", fileName + ".js.map"),
    path.join(tempDir, fileName + ".js.map"),
  );
  fs.copyFileSync(
    path.join("dist", "vendors.js.map"),
    path.join(tempDir, "vendors.js.map"),
  );
} catch {}

// Create zip file with quiet mode to avoid buffer overflow
const zipFile = `${handlerFile}.zip`;
execFileSync("zip", ["-q", "-r", path.join("..", zipFile), "."], {
  cwd: tempDir,
});

// Clean up
fs.rmSync(tempDir, { recursive: true, force: true });

console.log(`Created: ${zipFile}`);
