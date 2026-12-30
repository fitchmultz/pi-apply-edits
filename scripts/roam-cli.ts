// @earendil-works/pi-roam enforces its engine floor only at the CLI entry point.
const minimumNode = "26.15.1";
function isCiEnvironment(ciValue: string | undefined): boolean {
  return ciValue !== undefined && ciValue !== "" && ciValue !== "false" && ciValue !== "0";
}

function resolveRoamCliSkip(): string | false {
  if (process.versions.node.localeCompare(minimumNode, "en", { numeric: true }) >= 0) {
    return false;
  }
  const reason = `pi-roam CLI requires Node >= ${minimumNode} (current: ${process.versions.node})`;
  if (isCiEnvironment(process.env["CI"])) {
    throw new Error(
      `${reason}; refusing to skip check:roam in CI. Upgrade CI Node.js to >= ${minimumNode}.`,
    );
  }
  return reason;
}

export const roamCliSkip: string | false = resolveRoamCliSkip();
