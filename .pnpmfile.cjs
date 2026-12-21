// Frameleaf 1.4.0 pnpm package resolution hook.
// Production server containers omit optional dependencies, so promote the
// platform-specific exiftool runtime package into regular dependencies.
function promoteExiftoolPlatformPackage(pkg) {
  if (!pkg || pkg.name !== "exiftool-vendored") {
    return pkg;
  }

  const targetBinary =
    process.platform === "win32"
      ? "exiftool-vendored.exe"
      : "exiftool-vendored.pl";
  const resolvedVersion = pkg.optionalDependencies?.[targetBinary];

  if (!resolvedVersion) {
    return pkg;
  }

  pkg.dependencies = pkg.dependencies ?? {};
  pkg.dependencies[targetBinary] = resolvedVersion;
  delete pkg.optionalDependencies[targetBinary];

  return pkg;
}

module.exports = { hooks: { readPackage: promoteExiftoolPlatformPackage } };
