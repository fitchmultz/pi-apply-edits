// @earendil-works/pi-roam enforces its engine floor only at the CLI entry point.
const minimumNode = "26.15.1";
export const roamCliSkip =
  process.versions.node.localeCompare(minimumNode, "en", { numeric: true }) < 0
    ? `pi-roam CLI requires Node >= ${minimumNode} (current: ${process.versions.node})`
    : false;
