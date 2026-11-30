/**
 * Host half of the open-in-codium bundle.
 *
 * The Client module owns both controls and reuses the Session Remote that
 * already launches native applications (`workspacePathApplications` +
 * `openWorkspacePath`), so this bundle registers no Host route and starts no
 * subprocess. The row exists so the Loader mounts the package and the Web
 * client graph picks up its `dsh.client` module.
 */
export function apply() {}
