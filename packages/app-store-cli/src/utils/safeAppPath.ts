import fs from "node:fs";
import path from "node:path";

const RESERVED_NAMES = new Set([
  "templates",
  "repositories",
  "tests",
  "ee",
  "_components",
  "_lib",
  "_pages",
  "_utils",
  "node_modules",
]);

export function validateAppSlug(slug: string): void {
  if (
    typeof slug !== "string" ||
    slug.length < 1 ||
    slug.length > 128 ||
    !/^[a-z0-9][a-z0-9_-]*$/.test(slug)
  ) {
    throw new Error("Invalid application slug");
  }

  if (
    RESERVED_NAMES.has(slug.toLowerCase()) ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(slug)
  ) {
    throw new Error("Reserved application slug");
  }
}

function lstatIfPresent(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

export function resolveSafeAppPath(
  base: string,
  slug: string
): string {
  validateAppSlug(slug);

  const root = path.resolve(base);
  const rootInfo = fs.lstatSync(root);

  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("Invalid application base directory");
  }

  const realRoot = fs.realpathSync(root);
  const destination = path.resolve(realRoot, slug);
  const relative = path.relative(realRoot, destination);

  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    path.dirname(destination) !== realRoot
  ) {
    throw new Error("Application path escapes base directory");
  }

  const info = lstatIfPresent(destination);

  if (info) {
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Invalid application destination");
    }

    if (fs.realpathSync(destination) !== destination) {
      throw new Error("Application destination resolves elsewhere");
    }
  }

  return destination;
}

export function assertSafeDirectoryTree(root: string): void {
  const info = fs.lstatSync(root);

  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Invalid application directory");
  }

  for (const name of fs.readdirSync(root)) {
    const child = path.join(root, name);
    const childInfo = fs.lstatSync(child);

    if (childInfo.isSymbolicLink()) {
      throw new Error("Symbolic links are not permitted");
    }

    if (childInfo.isDirectory()) {
      assertSafeDirectoryTree(child);
    } else if (!childInfo.isFile() || childInfo.nlink > 1) {
      throw new Error("Unsupported application filesystem entry");
    }
  }
}

const GENERATED_APP_FILES = new Set([
  "analytics.services.generated.ts",
  "apps.metadata.generated.ts",
  "apps.server.generated.ts",
  "apps.browser.generated.tsx",
  "apps.schemas.generated.ts",
  "apps.keys-schemas.generated.ts",
  "bookerApps.metadata.generated.ts",
  "crm.apps.generated.ts",
  "calendar.services.generated.ts",
  "payment.services.generated.ts",
  "video.adapters.generated.ts",
  "redirect-apps.generated.ts",
]);

export function validateGeneratedAppFile(
  base: string,
  fileName: string
): string {
  if (!GENERATED_APP_FILES.has(fileName)) {
    throw new Error("Unapproved generated application file");
  }

  const root = path.resolve(base);
  const rootInfo = fs.lstatSync(root);

  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("Invalid generated file base directory");
  }

  const realRoot = fs.realpathSync(root);
  const destination = path.join(realRoot, fileName);
  const info = lstatIfPresent(destination);

  if (info) {
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink > 1 ||
      fs.realpathSync(destination) !== destination
    ) {
      throw new Error("Unsafe generated file destination");
    }
  }

  return destination;
}

export function writeGeneratedAppFile(
  base: string,
  fileName: string,
  content: string
): string {
  const destination = validateGeneratedAppFile(base, fileName);
  const existing = lstatIfPresent(destination);

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;

  const flags = existing
    ? fs.constants.O_WRONLY | noFollow
    : fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      noFollow;

  const fd = fs.openSync(destination, flags, 0o644);

  try {
    const opened = fs.fstatSync(fd);
    const current = fs.lstatSync(destination);

    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.nlink !== 1 ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      (existing &&
        (existing.dev !== opened.dev ||
          existing.ino !== opened.ino))
    ) {
      throw new Error("Generated file changed during validation");
    }

    validateGeneratedAppFile(base, fileName);

    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }

  return destination;
}
