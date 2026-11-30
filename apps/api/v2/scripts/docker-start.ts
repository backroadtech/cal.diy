import { execFileSync } from "node:child_process";

function isDockerAvailable(): boolean {
  try {
    execFileSync("docker", ["--version"], {
      stdio: "ignore",
      shell: false,
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

function isComposeAvailable(): boolean {
  try {
    execFileSync("docker", ["compose", "version"], {
      stdio: "ignore",
      shell: false,
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

function isLegacyComposeAvailable(): boolean {
  try {
    execFileSync("docker-compose", ["--version"], {
      stdio: "ignore",
      shell: false,
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

try {
  if (!isDockerAvailable()) {
    throw new Error("Docker is unavailable");
  }

  if (isComposeAvailable()) {
    console.log("Starting containers with docker compose...");
    execFileSync("docker", ["compose", "up", "-d"], {
      stdio: "inherit",
      shell: false,
    });
  } else if (isLegacyComposeAvailable()) {
    console.log("Starting containers with docker-compose...");
    execFileSync("docker-compose", ["up", "-d"], {
      stdio: "inherit",
      shell: false,
    });
  } else {
    throw new Error("Neither Docker Compose implementation is available");
  }
} catch (error) {
  console.error(
    `Error: ${error instanceof Error ? error.message : "Unknown error occurred"}`
  );
  process.exit(1);
}
