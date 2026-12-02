import type { PluginServerContext } from "@getpaseo/plugin/server";
import { clearLauncherInbox } from "./server/launcher-inbox";
import { performMarkReady, performMerge } from "./server/merge";
import {
  acknowledgeViewerUpdates,
  resolveViewerScope,
  startBackgroundRefresh,
} from "./server/viewer-scope";
import { profileMemory } from "./shared/profile-memory";
import {
  acknowledgeViewerScope,
  markPullRequestReady,
  mergePullRequest,
  viewerScope,
} from "./shared/viewer-scope";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(profileMemory);
  server.handle(viewerScope, resolveViewerScope);
  server.handle(acknowledgeViewerScope, acknowledgeViewerUpdates);
  server.handle(mergePullRequest, performMerge);
  server.handle(markPullRequestReady, performMarkReady);
  // Keep GitHub data warm so opening the radar never waits on gh.
  const stop = startBackgroundRefresh();
  return async () => {
    stop();
    await clearLauncherInbox();
  };
}
