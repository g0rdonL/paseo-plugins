import {
  openExternalUrl,
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/react-native";
import { Icon, Modal, FlatList as SheetFlatList } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextStyle,
  View,
} from "react-native";
import { profileMemory, type RememberedPick } from "../shared/profile-memory";
import {
  acknowledgeViewerScope,
  markPullRequestReady,
  mergePullRequest,
} from "../shared/viewer-scope";
import { launchFromDefaultProvider, launchFromPick, pickProfile } from "./agent-launch";
import {
  agentActionFor,
  agentActionHint,
  BUCKET_TITLES,
  BUCKETS,
  buildAgentPrompt,
  checkSummary,
  cycleWindowDays,
  filterPickerProfiles,
  filterProviderGroups,
  formatAge,
  hasActiveAgent,
  isMergeable,
  listAvailableProviders,
  loadProviderModels,
  matchesRow,
  openPullRequestUrl,
  type ProviderModel,
  type ProviderModelGroup,
  type RadarBucket,
  type RadarRow,
  SORT_KEYS,
  SORT_TITLES,
  type SortKey,
  sortRows,
} from "./radar";
import {
  DIRECTORY_PARTIAL,
  LOOKUP_CAPPED,
  parseRadarParams,
  type RadarFilter,
  VIEWER_URL_LIMIT,
} from "./screen-state";
import { useRadar } from "./use-radar";

const CLOCK_TICK_MS = 30_000;

type SavedView = "security" | "updated" | "stale" | "automation";

const SAVED_VIEW_TITLES: Record<SavedView, string> = {
  security: "Security",
  updated: "Updated",
  stale: "Stale",
  automation: "Automation",
};

const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1_000;

function bucketColor(bucket: RadarBucket, colors: PluginSurfaceProps["theme"]["colors"]): string {
  if (bucket === "needs-you") return colors.statusDanger;
  if (bucket === "ready") return colors.statusSuccess;
  if (bucket === "being-handled") return colors.accent;
  return colors.statusWarning;
}

function agentState(row: RadarRow): string {
  const agent = row.agents[0];
  if (!agent) return "No active agent";
  const extra = row.agents.length > 1 ? ` +${row.agents.length - 1}` : "";
  if (agent.pendingPermissions > 0) return `${agent.title} · permission${extra}`;
  if (agent.requiresAttention && agent.attentionReason !== "finished") {
    return `${agent.title} · needs input${extra}`;
  }
  return `${agent.title} · ${agent.status}${extra}`;
}

// Below this width (px) the radar uses its compact card layout: actions under the text.
const NARROW_PANE_WIDTH = 640;

// Single-line text that scrolls sideways instead of wrapping, so narrow panes keep each line short.
function ScrollingText({
  style,
  children,
}: {
  style: TextStyle | TextStyle[];
  children: ReactNode;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={scrollingTextStyles.scroller}
      contentContainerStyle={scrollingTextStyles.content}
    >
      <Text style={[style, scrollingTextStyles.text]} numberOfLines={1}>
        {children}
      </Text>
    </ScrollView>
  );
}

const scrollingTextStyles = StyleSheet.create({
  scroller: { flexGrow: 0, flexShrink: 1, alignSelf: "stretch" },
  content: { flexGrow: 1 },
  text: { flexShrink: 0 },
});

type PickerProfile = { id: string; name: string; provider: string; model?: string };

type PickerItem =
  | { kind: "profile"; id: string; profile: PickerProfile }
  | { kind: "provider"; id: string; group: ProviderModelGroup; expanded: boolean }
  | { kind: "model"; id: string; provider: string; model: ProviderModel }
  | { kind: "section"; id: string; title: string }
  | { kind: "status"; id: string; message: string };

export function PrRadar({
  theme,
  layout,
  host,
  navigation,
  params = {},
}: PluginSurfaceProps & { params?: Record<string, string> }) {
  const queryClient = useQueryClient();
  const acknowledgeUpdates = useRpc(acknowledgeViewerScope);
  const parsed = parseRadarParams(params);
  // layout.compact follows the window, so a narrow pane (e.g. the right-hand Explorer) in a
  // wide window still got the wide card. Measure the radar's own width as well.
  const [paneWidth, setPaneWidth] = useState(0);
  const compact = layout.compact || (paneWidth > 0 && paneWidth < NARROW_PANE_WIDTH);
  const [filter, setFilterState] = useState<RadarFilter | null>(parsed.filter);
  const [focusedPr, setFocusedPr] = useState<string | null>(parsed.pr);
  // Chips are local state: openScreen would push a new screen per tap. A chip press also ends PR focus.
  const setFilter = (value: RadarFilter | null) => {
    setFilterState(value);
    setFocusedPr(null);
  };
  const selected = BUCKETS.includes(filter as RadarBucket) ? (filter as RadarBucket) : null;
  const activeOnly = filter === "active";
  const savedView =
    filter && ["security", "updated", "stale", "automation"].includes(filter)
      ? (filter as SavedView)
      : null;
  const [windowDays, setWindowDays] = useState(30);
  const [sortKey, setSortKey] = useState<SortKey>("mergeable");
  const [search, setSearch] = useState("");
  const [sortOpen, setSortOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [openError, setOpenError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  // The row the profile/model picker modal is open for; null keeps the modal closed.
  const [pickerRow, setPickerRow] = useState<RadarRow | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string>>(new Set());
  const openPicker = (row: RadarRow) => {
    setPickerSearch("");
    setExpandedProviders(new Set());
    setPickerRow(row);
  };
  const memory = useSettings(profileMemory);
  const rememberedPicks = memory.status === "ready" ? memory.values : {};
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const {
    paseo,
    queryKey,
    data,
    error,
    isPending,
    refetch,
    rawRows,
    rows,
    viewerData,
    viewerError,
    isFetching,
    refetchViewer,
  } = useRadar(host.id, windowDays);

  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(clock);
  }, []);

  const acknowledgeMutation = useMutation({
    mutationFn: () => acknowledgeUpdates({ windowDays }),
    onSuccess: async () => {
      setActionNotice("PR Radar updates marked as seen.");
      await refetchViewer();
    },
    onError: (mutationError) => {
      setOpenError(
        mutationError instanceof Error ? mutationError.message : "Could not clear radar updates.",
      );
    },
  });
  const mergeRpc = useRpc(mergePullRequest);
  const markReadyRpc = useRpc(markPullRequestReady);
  const mergeMutation = useMutation({
    mutationFn: (row: RadarRow) =>
      mergeRpc({ url: row.url }).then((result) => {
        if (result.error) throw new Error(result.error);
        return result;
      }),
    onMutate: () => {
      setOpenError(null);
      setActionNotice(null);
    },
    onSuccess: (result, row) => {
      setActionNotice(
        `Merged ${row.repository}#${row.number ?? "PR"}${
          result.method ? ` via ${result.method}` : ""
        }.`,
      );
    },
    onError: (mutationError, row) => {
      setOpenError(
        `Could not merge ${row.repository}#${row.number ?? "PR"}: ${
          mutationError instanceof Error ? mutationError.message : "unknown error"
        }`,
      );
    },
    onSettled: () => {
      void Promise.all([refetch(), refetchViewer()]);
    },
  });
  const markReadyMutation = useMutation({
    mutationFn: (row: RadarRow) =>
      markReadyRpc({ url: row.url }).then((result) => {
        if (result.error) throw new Error(result.error);
        return result;
      }),
    onMutate: () => {
      setOpenError(null);
      setActionNotice(null);
    },
    onSuccess: (_result, row) => {
      setActionNotice(`Marked ${row.repository}#${row.number ?? "PR"} as ready for review.`);
    },
    onError: (mutationError, row) => {
      setOpenError(
        `Could not mark ${row.repository}#${row.number ?? "PR"} ready: ${
          mutationError instanceof Error ? mutationError.message : "unknown error"
        }`,
      );
    },
    onSettled: () => {
      void Promise.all([refetch(), refetchViewer()]);
    },
  });
  const [pendingMergeId, setPendingMergeId] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingMergeId) return undefined;
    const timer = setTimeout(() => setPendingMergeId(null), 3500);
    return () => clearTimeout(timer);
  }, [pendingMergeId]);
  const handleMerge = useCallback(
    (row: RadarRow) => {
      if (pendingMergeId !== row.id) {
        setPendingMergeId(row.id);
        return;
      }
      setPendingMergeId(null);
      mergeMutation.mutate(row);
    },
    [mergeMutation, pendingMergeId],
  );
  const agentMutation = useMutation({
    mutationFn: async ({ row, pick }: { row: RadarRow; pick: RememberedPick | null }) => {
      const action = agentActionFor(row);
      if (!action) throw new Error("No agent action is available for this pull request.");
      const prompt = buildAgentPrompt(row);
      if (action.kind === "ask") {
        await paseo.agents.ref(action.agentId).send(prompt);
        return `Asked an agent to handle ${row.repository}#${row.number ?? "PR"}.`;
      }

      const { config } = await paseo.config.get();
      const picked = launchFromPick(config.agentProfiles ?? [], pick);
      const launch = picked?.launch ?? (await launchFromDefaultProvider(paseo.providers));
      const agentOptions = {
        config: launch.config,
        title: `PR Radar: ${row.repository}#${row.number ?? "PR"}`,
        prompt,
      };
      const targetWorkspace =
        action.kind === "checkout"
          ? await paseo.workspaces.create({
              title: `${row.reviewRequestedFromMe ? "Review" : "Work on"} ${row.repository}#${action.number}`,
              source: {
                kind: "worktree",
                cwd: action.cwd,
                action: "checkout",
                checkoutSource: {
                  kind: "change_request",
                  forge: "github",
                  number: action.number,
                  projectPath: action.repository,
                },
              },
            })
          : paseo.workspaces.ref(action.workspaceId);
      const created = await targetWorkspace.agents.create(agentOptions);
      if (navigation) {
        const target = { agentId: created.id, serverId: host.id };
        navigation.openAgent(target);
      }
      if (picked && memory.status === "ready") {
        void memory.save(
          { ...memory.values, [row.repository.toLowerCase()]: picked.remember },
          memory.revision,
        );
      }
      return `Started ${launch.label} for ${row.repository}#${row.number ?? "PR"}.`;
    },
    onMutate: () => {
      setOpenError(null);
      setActionNotice(null);
    },
    onSuccess: (message) => {
      setActionNotice(message);
    },
    onError: (mutationError) => {
      setOpenError(
        mutationError instanceof Error ? mutationError.message : "Could not contact an agent.",
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  const profilesQuery = useQuery({
    queryKey: ["pr-radar-agent-profiles", host.id],
    queryFn: async () => (await paseo.config.get()).config.agentProfiles ?? [],
    // Profiles load lazily: only the picker needs them outside the start action itself.
    enabled: pickerRow !== null,
    staleTime: 60_000,
  });
  // Models load lazily with the picker, one query per provider so each group shows as it arrives.
  const providersQuery = useQuery({
    queryKey: ["pr-radar-providers", host.id],
    queryFn: () => listAvailableProviders(paseo.providers),
    enabled: pickerRow !== null,
    staleTime: 60_000,
  });
  const providerIds = providersQuery.data ?? [];
  const providerModelQueries = useQueries({
    queries: providerIds.map((provider) => ({
      queryKey: ["pr-radar-provider-models", host.id, provider],
      queryFn: () => loadProviderModels(paseo.providers, provider),
      enabled: pickerRow !== null,
      staleTime: 60_000,
      retry: false,
    })),
  });
  // A provider that fails or has no selectable models drops out of the list.
  const modelGroups: ProviderModelGroup[] = providerIds.flatMap((provider, index) => {
    const models = providerModelQueries[index]?.data;
    return models && models.length > 0 ? [{ provider, models }] : [];
  });
  const loadingProviders = providerIds.filter(
    (_provider, index) => providerModelQueries[index]?.isPending,
  );
  const counts = useMemo(() => {
    const result: Record<RadarBucket, number> = {
      "needs-you": 0,
      ready: 0,
      "being-handled": 0,
      waiting: 0,
    };
    for (const row of rows) result[row.bucket] += 1;
    return result;
  }, [rows]);
  const activeCount = useMemo(
    () => rows.filter((row) => hasActiveAgent(row.agents)).length,
    [rows],
  );
  const savedViewCounts = useMemo<Record<SavedView, number>>(
    () => ({
      security: rows.filter(({ isSecurity }) => isSecurity).length,
      updated: rows.filter(({ changes }) => changes.length > 0).length,
      stale: rows.filter(
        ({ activityAt }) => activityAt && now - Date.parse(activityAt) >= STALE_AFTER_MS,
      ).length,
      automation: rows.filter(({ authorKind }) => authorKind === "bot").length,
    }),
    [now, rows],
  );
  const visibleRows = useMemo(
    () =>
      rows.filter((row) => {
        const matchesSavedView =
          !savedView ||
          (savedView === "security" && row.isSecurity) ||
          (savedView === "updated" && row.changes.length > 0) ||
          (savedView === "stale" &&
            Boolean(row.activityAt && now - Date.parse(row.activityAt) >= STALE_AFTER_MS)) ||
          (savedView === "automation" && row.authorKind === "bot");
        return (
          (!focusedPr || row.id === focusedPr) &&
          (!selected || row.bucket === selected) &&
          (!activeOnly || hasActiveAgent(row.agents)) &&
          matchesSavedView &&
          matchesRow(row, search)
        );
      }),
    [activeOnly, now, rows, savedView, search, selected, focusedPr],
  );
  const sortedRows = useMemo(() => sortRows(visibleRows, sortKey), [visibleRows, sortKey]);

  const styles = useMemo(() => {
    const gutter = compact ? 14 : 24;
    const mutedBorder = `${theme.colors.foregroundMuted}35`;
    return {
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: {
        width: "100%" as const,
        maxWidth: 1180,
        alignSelf: "center" as const,
        paddingBottom: 48,
      },
      header: {
        paddingHorizontal: gutter,
        paddingTop: compact ? 18 : 28,
        paddingBottom: 18,
        gap: 14,
      },
      signalLine: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 12,
      },
      signalLabel: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      signalDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
        backgroundColor: theme.colors.statusSuccess,
      },
      eyebrow: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700" as const,
        letterSpacing: 1.8,
      },
      heroDetail: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 18 },
      summary: {
        flexDirection: compact ? ("column" as const) : ("row" as const),
        gap: 1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.border,
        borderRadius: 12,
        overflow: "hidden" as const,
      },
      metric: {
        flex: 1,
        paddingHorizontal: compact ? 13 : 16,
        paddingVertical: compact ? 10 : 14,
        backgroundColor: theme.colors.surface1,
        flexDirection: compact ? ("row" as const) : ("column" as const),
        alignItems: compact ? ("center" as const) : ("flex-start" as const),
        justifyContent: "space-between" as const,
        gap: 3,
      },
      metricValue: {
        color: theme.colors.foreground,
        fontSize: compact ? 22 : 30,
        fontWeight: "800" as const,
      },
      metricLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 10,
        fontWeight: "700" as const,
        letterSpacing: 0.7,
        textTransform: "uppercase" as const,
      },
      refresh: {
        minHeight: 36,
        justifyContent: "center" as const,
        paddingHorizontal: 12,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      refreshPressed: { opacity: 0.72 },
      refreshText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      filters: { gap: 6 },
      chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      // Filter chips stay on one line and scroll sideways instead of wrapping.
      chipScroller: { flexGrow: 0 },
      chipRow: { flexDirection: "row" as const, gap: 6, paddingRight: 6 },
      chip: {
        minHeight: 28,
        justifyContent: "center" as const,
        paddingHorizontal: 9,
        borderWidth: 1,
        borderColor: mutedBorder,
        borderRadius: 14,
      },
      chipActive: {
        backgroundColor: theme.colors.foreground,
        borderColor: theme.colors.foreground,
      },
      chipText: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" as const },
      chipTextActive: { color: theme.colors.surface0 },
      // Lens chips are secondary filters: smaller, borderless, so the bucket row reads first.
      lensChip: {
        minHeight: 24,
        justifyContent: "center" as const,
        paddingHorizontal: 8,
        borderRadius: 12,
        backgroundColor: theme.colors.surface1,
      },
      lensChipActive: { backgroundColor: theme.colors.accent },
      lensChipText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      lensChipTextActive: { color: theme.colors.accentForeground },
      searchRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      search: {
        flex: 1,
        minHeight: 34,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 6,
        fontSize: 13,
      },
      setting: {
        minHeight: 34,
        justifyContent: "center" as const,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
      },
      settingOpen: { borderColor: theme.colors.accent },
      settingText: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      warning: {
        marginHorizontal: gutter,
        marginBottom: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderLeftWidth: 3,
        borderLeftColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
      },
      warningText: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      row: {
        position: "relative" as const,
        flexDirection: "row" as const,
        marginHorizontal: gutter,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        minHeight: compact ? 152 : 122,
      },
      rail: { width: 3, marginVertical: 14, borderRadius: 2 },
      rowBody: {
        flex: 1,
        paddingVertical: 14,
        paddingLeft: 12,
        gap: 6,
      },
      rowTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingRight: 80,
      },
      copyButton: {
        position: "absolute" as const,
        top: 10,
        right: 0,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
      },
      copyText: { color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" as const },
      identifier: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700" as const,
        letterSpacing: 0.4,
        textTransform: "uppercase" as const,
      },
      badge: {
        color: theme.colors.foregroundMuted,
        fontSize: 10,
        fontWeight: "700" as const,
        borderWidth: 1,
        borderColor: mutedBorder,
        borderRadius: 4,
        paddingHorizontal: 5,
        paddingVertical: 2,
      },
      badgeDanger: {
        color: theme.colors.statusDanger,
        borderColor: theme.colors.statusDanger,
        backgroundColor: `${theme.colors.statusDanger}1f`,
      },
      badgeWarning: {
        color: theme.colors.statusWarning,
        borderColor: theme.colors.statusWarning,
        backgroundColor: `${theme.colors.statusWarning}1f`,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: compact ? 15 : 16,
        fontWeight: "700" as const,
        lineHeight: 21,
      },
      reasonLine: { flexDirection: "row" as const, alignItems: "center" as const, gap: 7 },
      reasonDot: { width: 7, height: 7, borderRadius: 4 },
      reason: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      metadata: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      actions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingLeft: compact ? 0 : 12,
        paddingTop: compact ? 4 : 0,
      },
      action: {
        minHeight: 34,
        justifyContent: "center" as const,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 7,
        backgroundColor: theme.colors.surface1,
      },
      actionPrimary: { borderColor: theme.colors.accent },
      actionAgent: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      actionPicker: { paddingHorizontal: 7 },
      actionAgentText: { color: theme.colors.accentForeground },
      // Merge is the one irreversible action on the screen; green keeps it distinct from
      // navigation buttons. Rest state is outlined, the confirm tap fills it.
      actionMerge: {
        borderColor: theme.colors.statusSuccess,
        backgroundColor: `${theme.colors.statusSuccess}1f`,
      },
      actionMergeConfirm: {
        borderColor: theme.colors.statusSuccess,
        backgroundColor: theme.colors.statusSuccess,
      },
      actionMergeText: { color: theme.colors.statusSuccess },
      // surface0, not white: Dracula's success green is light and white text fails contrast.
      actionMergeConfirmText: { color: theme.colors.surface0 },
      actionDisabled: { opacity: 0.55 },
      actionText: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      actionPrimaryText: { color: theme.colors.accent },
      empty: {
        paddingHorizontal: gutter,
        paddingVertical: 52,
        alignItems: "center" as const,
        gap: 8,
      },
      emptyTitle: { color: theme.colors.foreground, fontSize: 18, fontWeight: "700" as const },
      emptyDetail: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
        textAlign: "center" as const,
        maxWidth: 420,
      },
      error: { color: theme.colors.statusDanger, fontSize: 13, lineHeight: 18 },
      notice: { color: theme.colors.statusSuccess, fontSize: 13, lineHeight: 18 },
      spinner: { marginVertical: 52 },
      profileRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingVertical: 8,
        paddingHorizontal: 4,
        borderRadius: 8,
      },
      profileBody: { flex: 1, gap: 1 },
      profileName: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      pickerSearch: { paddingHorizontal: 20, paddingTop: 6, paddingBottom: 10 },
      pickerList: { paddingHorizontal: 16, paddingBottom: 24 },
      pickerSection: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700" as const,
        letterSpacing: 1.2,
        textTransform: "uppercase" as const,
        marginTop: 14,
        marginBottom: 6,
        paddingHorizontal: 4,
      },
      pickerCount: { color: theme.colors.foregroundMuted, fontSize: 12 },
      // Model rows indent past the provider header's chevron so the names share one rail.
      modelIndent: { paddingLeft: 28 },
    };
  }, [compact, theme]);

  const openPr = useCallback(async (row: RadarRow) => {
    setOpenError(null);
    try {
      await openPullRequestUrl(row.url, openExternalUrl);
    } catch {
      setOpenError(`Could not open ${row.repository}#${row.number ?? "PR"}.`);
    }
  }, []);

  const copyPrLink = useCallback(async (row: RadarRow) => {
    setOpenError(null);
    try {
      await copyText(row.url);
      setCopiedId(row.id);
      setTimeout(() => setCopiedId((current) => (current === row.id ? null : current)), 1500);
    } catch {
      setOpenError(`Could not copy the link for ${row.repository}#${row.number ?? "PR"}.`);
    }
  }, []);

  const renderRow = ({ item }: { item: RadarRow }) => {
    const color = bucketColor(item.bucket, theme.colors);
    const age = formatAge(item.activityAt, now);
    const isStale = Boolean(item.activityAt && now - Date.parse(item.activityAt) >= STALE_AFTER_MS);
    const branchSummary =
      item.headRefName && item.baseRefName ? ` · ${item.headRefName} → ${item.baseRefName}` : "";
    const primaryAgent = item.agents[0];
    const agentAction = agentActionFor(item);
    const actionHint = agentActionHint(item);
    const rememberedPick = rememberedPicks[item.repository.toLowerCase()] ?? null;
    const actionPending = agentMutation.isPending && agentMutation.variables?.row.id === item.id;
    const ownershipLabel = item.reviewRequestedFromMe
      ? "REVIEW"
      : item.ownership === "mine"
        ? "YOURS"
        : item.ownership === "external"
          ? "EXTERNAL"
          : "SCOPE UNKNOWN";
    const canMerge = isMergeable(item);
    const canMarkReady = item.ownership === "mine" && item.isDraft && item.number !== null;
    const mergePendingForRow = mergeMutation.isPending && mergeMutation.variables?.id === item.id;
    const markReadyPendingForRow =
      markReadyMutation.isPending && markReadyMutation.variables?.id === item.id;
    const confirmPendingForRow = pendingMergeId === item.id;
    const actions = (
      <View style={styles.actions}>
        {agentAction ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${agentAction.kind === "ask" ? "Ask an agent to handle" : "Start an agent for"} ${item.repository} ${item.number ?? ""}`}
            accessibilityState={{ busy: actionPending, disabled: agentMutation.isPending }}
            disabled={agentMutation.isPending}
            onPress={() =>
              agentMutation.mutate({
                row: item,
                pick: agentAction.kind === "ask" ? null : rememberedPick,
              })
            }
            style={({ pressed }) => [
              styles.action,
              styles.actionAgent,
              (pressed || actionPending) && styles.refreshPressed,
              agentMutation.isPending && styles.actionDisabled,
            ]}
          >
            <Text style={[styles.actionText, styles.actionAgentText]}>
              {actionPending
                ? agentAction.kind === "ask"
                  ? "Sending…"
                  : "Starting…"
                : agentAction.kind === "ask"
                  ? "Ask agent"
                  : "Start agent"}
            </Text>
          </Pressable>
        ) : null}
        {agentAction && agentAction.kind !== "ask" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Choose the agent profile or model for ${item.repository}`}
            accessibilityState={{ disabled: agentMutation.isPending }}
            disabled={agentMutation.isPending}
            onPress={() => openPicker(item)}
            style={({ pressed }) => [
              styles.action,
              styles.actionAgent,
              styles.actionPicker,
              pressed && styles.refreshPressed,
              agentMutation.isPending && styles.actionDisabled,
            ]}
          >
            <Icon name="ChevronDown" size={14} color={theme.colors.accentForeground} />
          </Pressable>
        ) : null}
        {canMarkReady ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Mark pull request ${item.repository} ${item.number ?? ""} ready for review`}
            accessibilityState={{
              busy: markReadyPendingForRow,
              disabled: markReadyMutation.isPending,
            }}
            disabled={markReadyMutation.isPending}
            onPress={() => markReadyMutation.mutate(item)}
            style={({ pressed }) => [
              styles.action,
              styles.actionPrimary,
              (pressed || markReadyPendingForRow) && styles.refreshPressed,
              markReadyMutation.isPending && styles.actionDisabled,
            ]}
          >
            <Text style={[styles.actionText, styles.actionPrimaryText]}>
              {markReadyPendingForRow ? "Marking…" : "Mark as ready"}
            </Text>
          </Pressable>
        ) : null}
        {canMerge ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              confirmPendingForRow
                ? `Confirm merge of pull request ${item.repository} ${item.number ?? ""}`
                : `Merge pull request ${item.repository} ${item.number ?? ""}`
            }
            accessibilityState={{ busy: mergePendingForRow, disabled: mergeMutation.isPending }}
            disabled={mergeMutation.isPending}
            onPress={() => handleMerge(item)}
            style={({ pressed }) => [
              styles.action,
              confirmPendingForRow ? styles.actionMergeConfirm : styles.actionMerge,
              (pressed || mergePendingForRow) && styles.refreshPressed,
              mergeMutation.isPending && styles.actionDisabled,
            ]}
          >
            <Text
              style={[
                styles.actionText,
                confirmPendingForRow ? styles.actionMergeConfirmText : styles.actionMergeText,
              ]}
            >
              {mergePendingForRow ? "Merging…" : confirmPendingForRow ? "Confirm merge" : "Merge"}
            </Text>
          </Pressable>
        ) : null}
        {navigation && primaryAgent ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open agent ${primaryAgent.title}`}
            onPress={() => {
              const target = { agentId: primaryAgent.id, serverId: host.id };
              navigation.openAgent(target);
            }}
            style={({ pressed }) => [styles.action, pressed && styles.refreshPressed]}
          >
            <Text style={styles.actionText}>Open agent</Text>
          </Pressable>
        ) : null}
        {navigation && !primaryAgent && item.workspaceIds[0] ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open workspace for ${item.repository} ${item.number ?? ""}`}
            onPress={() => {
              const target = { workspaceId: item.workspaceIds[0], serverId: host.id };
              navigation.openWorkspace(target);
            }}
            style={({ pressed }) => [styles.action, pressed && styles.refreshPressed]}
          >
            <Text style={styles.actionText}>Open workspace</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open pull request ${item.repository} ${item.number ?? ""}`}
          onPress={() => void openPr(item)}
          style={({ pressed }) => [styles.action, pressed && styles.refreshPressed]}
        >
          <Text style={styles.actionText}>Open PR</Text>
        </Pressable>
      </View>
    );

    return (
      <View style={styles.row}>
        <View style={[styles.rail, { backgroundColor: color }]} />
        <View style={styles.rowBody}>
          <View style={styles.rowTop}>
            <Text style={styles.identifier} numberOfLines={1}>
              {item.repository}
              {item.number ? ` #${item.number}` : ""}
            </Text>
            <Text style={styles.badge}>{ownershipLabel}</Text>
            {item.isDraft ? <Text style={[styles.badge, styles.badgeWarning]}>DRAFT</Text> : null}
            {item.authorKind === "bot" ? <Text style={styles.badge}>BOT</Text> : null}
            {item.isSecurity ? (
              <Text style={[styles.badge, styles.badgeDanger]}>SECURITY</Text>
            ) : null}
            {isStale ? <Text style={styles.badge}>STALE</Text> : null}
          </View>
          <ScrollingText style={styles.title}>{item.title}</ScrollingText>
          <View style={styles.reasonLine}>
            <View style={[styles.reasonDot, { backgroundColor: color }]} />
            <ScrollingText style={[styles.reason, { color }]}>{item.reason}</ScrollingText>
          </View>
          <Text style={styles.metadata} numberOfLines={1} ellipsizeMode="middle">
            {checkSummary(item)}
            {branchSummary}
          </Text>
          <Text style={styles.metadata} numberOfLines={1} ellipsizeMode="tail">
            {item.author ? `${item.author} · ` : ""}
            {agentState(item)}
            {age ? ` · activity ${age} ago` : ""}
            {item.comments > 0 ? ` · ${item.comments} comments` : ""}
          </Text>
          {actionHint ? (
            <Text style={styles.metadata} numberOfLines={2}>
              {actionHint}
            </Text>
          ) : null}
          {item.changes.length > 0 ? (
            <Text style={styles.notice} numberOfLines={2}>
              Updated · {item.changes.join(" · ")}
            </Text>
          ) : null}
          {compact ? actions : null}
        </View>
        {compact ? null : actions}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Copy link to pull request ${item.repository} ${item.number ?? ""}`}
          onPress={() => void copyPrLink(item)}
          style={({ pressed }) => [styles.copyButton, pressed && styles.refreshPressed]}
        >
          <Text style={styles.copyText}>{copiedId === item.id ? "Copied" : "Copy link"}</Text>
        </Pressable>
      </View>
    );
  };

  const totalCopy = `${rows.length} open ${rows.length === 1 ? "pull request" : "pull requests"}; ${rawRows.length} linked to ${data?.workspaceCount ?? 0} workspaces`;
  const emptyCopy = focusedPr
    ? "This pull request is not in the current queue."
    : search
      ? "No pull requests match this search."
      : activeOnly
        ? "No pull requests have a running or initializing agent."
        : savedView
          ? `No pull requests match the ${SAVED_VIEW_TITLES[savedView].toLowerCase()} view.`
          : selected
            ? "No pull requests are in this queue."
            : "No open pull requests are visible to GitHub or linked to a Paseo workspace.";
  const summaryMetrics: { label: string; value: number; color?: string }[] = [
    {
      label: "Action now",
      value: counts["needs-you"],
      color: counts["needs-you"] > 0 ? theme.colors.statusDanger : undefined,
    },
    {
      label: "Ready",
      value: counts.ready,
      color: counts.ready > 0 ? theme.colors.statusSuccess : undefined,
    },
    { label: "Handled", value: counts["being-handled"] },
    { label: "Waiting", value: counts.waiting },
    { label: "Updates", value: viewerData?.updates ?? 0 },
    { label: "Agent PRs", value: activeCount },
  ];
  const allSelected = selected === null && !activeOnly && !savedView && !focusedPr;
  // Lenses are secondary filters. A lens with nothing behind it is hidden unless it is the
  // one currently applied, so the row only shows what can actually narrow the list.
  const lenses = [
    { key: "active" as const, title: "Active agents", count: activeCount, active: activeOnly },
    ...(Object.keys(SAVED_VIEW_TITLES) as SavedView[]).map((view) => ({
      key: view,
      title: SAVED_VIEW_TITLES[view],
      count: savedViewCounts[view],
      active: savedView === view,
    })),
  ].filter(({ count, active }) => count > 0 || active);

  const header = (
    <View style={styles.header}>
      <View style={styles.signalLine}>
        <View style={styles.signalLabel}>
          <View style={styles.signalDot} />
          <Text style={styles.eyebrow}>PR RADAR · {viewerData?.viewer ?? "GITHUB"}</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh pull request status"
          accessibilityState={{ busy: isFetching }}
          disabled={isFetching}
          onPress={() => void Promise.all([refetch(), refetchViewer()])}
          style={({ pressed }) => [styles.refresh, pressed && styles.refreshPressed]}
        >
          <Text style={styles.refreshText}>{isFetching ? "Scanning" : "Refresh"}</Text>
        </Pressable>
      </View>
      <Text style={styles.heroDetail}>{totalCopy}</Text>
      {focusedPr ? <Text style={styles.heroDetail}>Focused PR: {focusedPr}</Text> : null}
      {data?.truncated ? <Text style={styles.warningText}>{DIRECTORY_PARTIAL}</Text> : null}
      {rawRows.length > VIEWER_URL_LIMIT ? (
        <Text style={styles.warningText}>{LOOKUP_CAPPED}</Text>
      ) : null}
      <View accessibilityRole="summary" style={styles.summary}>
        {summaryMetrics.map(({ label, value, color: metricColor }) => (
          <View key={label} style={styles.metric}>
            <Text style={[styles.metricValue, metricColor ? { color: metricColor } : null]}>
              {value}
            </Text>
            <Text style={styles.metricLabel}>{label}</Text>
          </View>
        ))}
      </View>
      <View style={styles.filters}>
        <ScrollView
          accessibilityRole="tablist"
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.chipScroller}
          contentContainerStyle={styles.chipRow}
        >
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: allSelected }}
            onPress={() => setFilter(null)}
            style={[styles.chip, allSelected && styles.chipActive]}
          >
            <Text style={[styles.chipText, allSelected && styles.chipTextActive]}>
              All {rows.length}
            </Text>
          </Pressable>
          {BUCKETS.map((bucket) => {
            const active = selected === bucket;
            const tint = bucketColor(bucket, theme.colors);
            return (
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                key={bucket}
                onPress={() => setFilter(bucket)}
                style={[styles.chip, active && { backgroundColor: `${tint}26`, borderColor: tint }]}
              >
                <Text style={[styles.chipText, active && { color: tint }]}>
                  {BUCKET_TITLES[bucket]} {counts[bucket]}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
        {lenses.length > 0 ? (
          <ScrollView
            accessibilityRole="tablist"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.chipScroller}
            contentContainerStyle={styles.chipRow}
          >
            {lenses.map(({ key, title, count, active }) => (
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                key={key}
                onPress={() => setFilter(key)}
                style={[styles.lensChip, active && styles.lensChipActive]}
              >
                <Text style={[styles.lensChipText, active && styles.lensChipTextActive]}>
                  {title} {count}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
        <View style={styles.searchRow}>
          <TextInput
            accessibilityLabel="Filter pull requests"
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setSearch}
            placeholder="Filter by PR, branch, workspace, or agent"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.search}
            value={search}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Activity window: ${windowDays} days. Tap to change.`}
            onPress={() => setWindowDays(cycleWindowDays(windowDays))}
            style={({ pressed }) => [styles.setting, pressed && styles.refreshPressed]}
          >
            <Text style={styles.settingText}>{windowDays}d</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Sort: ${SORT_TITLES[sortKey]}. Tap to change.`}
            accessibilityState={{ expanded: sortOpen }}
            onPress={() => setSortOpen((open) => !open)}
            style={({ pressed }) => [
              styles.setting,
              sortOpen && styles.settingOpen,
              pressed && styles.refreshPressed,
            ]}
          >
            <Text style={styles.settingText}>{SORT_TITLES[sortKey]} ▾</Text>
          </Pressable>
        </View>
        {sortOpen ? (
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel="Sort pull requests"
            style={styles.chips}
          >
            {SORT_KEYS.map((key) => (
              <Pressable
                accessibilityRole="radio"
                accessibilityState={{ checked: sortKey === key }}
                key={key}
                onPress={() => {
                  setSortKey(key);
                  setSortOpen(false);
                }}
                style={[styles.chip, sortKey === key && styles.chipActive]}
              >
                <Text style={[styles.chipText, sortKey === key && styles.chipTextActive]}>
                  {SORT_TITLES[key]}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
      {viewerData ? (
        <View style={{ gap: 7 }}>
          <ScrollingText style={styles.heroDetail}>
            {viewerData.coverageNote}
            {viewerData.truncated ? " Results reached the 100-item inbox cap." : ""}
          </ScrollingText>
          {viewerData.updates > 0 ? (
            <ScrollingText style={styles.heroDetail}>
              These are PR state changes detected in the {windowDays}-day view. Marking them seen
              only clears PR Radar badges; it does not change GitHub notifications or pull requests.
            </ScrollingText>
          ) : null}
          {viewerData.updates > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Mark ${viewerData.updates} detected pull request updates as seen`}
              accessibilityState={{ busy: acknowledgeMutation.isPending }}
              disabled={acknowledgeMutation.isPending}
              onPress={() => acknowledgeMutation.mutate()}
              style={({ pressed }) => [styles.refresh, pressed && styles.refreshPressed]}
            >
              <Text style={styles.refreshText}>
                {acknowledgeMutation.isPending
                  ? "Marking…"
                  : `Mark ${viewerData.updates} updates seen`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {actionNotice ? <Text style={styles.notice}>{actionNotice}</Text> : null}
      {openError ? <Text style={styles.error}>{openError}</Text> : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error instanceof Error ? error.message : "Could not load the delivery queue."}
        </Text>
      ) : null}
      {viewerError ? (
        <Text accessibilityRole="alert" style={styles.error}>
          GitHub viewer identity is unavailable. Action buckets are conservative.
        </Text>
      ) : null}
    </View>
  );

  const pickerProfiles = profilesQuery.data ?? [];
  const pickerRemembered = pickerRow
    ? (rememberedPicks[pickerRow.repository.toLowerCase()] ?? null)
    : null;
  // A remembered model is the start choice, so no profile carries the check mark then.
  const checkedProfile =
    pickerRemembered?.kind === "model"
      ? null
      : pickProfile(pickerProfiles, pickerRemembered?.name ?? null);
  const checkedModel = pickerRemembered?.kind === "model" ? pickerRemembered : null;
  const pickerSearching = pickerSearch.trim().length > 0;
  const pickerItems = useMemo<PickerItem[]>(() => {
    const items: PickerItem[] = [];
    const profiles = filterPickerProfiles(profilesQuery.data ?? [], pickerSearch);
    const groups = filterProviderGroups(modelGroups, pickerSearch);
    if (!profilesQuery.isPending && profiles.length === 0 && !pickerSearching) {
      items.push({
        kind: "status",
        id: "profiles:empty",
        message: "No agent profiles are configured on this host.",
      });
    }
    for (const profile of profiles) {
      items.push({ kind: "profile", id: `profile:${profile.id}`, profile });
    }
    items.push({ kind: "section", id: "section:models", title: "Models" });
    const stillLoading = providersQuery.isPending || loadingProviders.length > 0;
    if (providersQuery.isError) {
      items.push({
        kind: "status",
        id: "models:error",
        message: "Could not load the provider models.",
      });
    } else if (groups.length === 0 && stillLoading) {
      items.push({ kind: "status", id: "models:loading", message: "Loading models…" });
    } else if (groups.length === 0) {
      const message = pickerSearching
        ? profiles.length > 0
          ? "No models match this search."
          : "No profiles or models match this search."
        : "No providers are available on this host.";
      items.push({ kind: "status", id: "models:empty", message });
    } else {
      for (const group of groups) {
        const expanded = pickerSearching || expandedProviders.has(group.provider);
        items.push({ kind: "provider", id: `provider:${group.provider}`, group, expanded });
        if (expanded) {
          for (const model of group.models) {
            items.push({
              kind: "model",
              id: `model:${group.provider}/${model.id}`,
              provider: group.provider,
              model,
            });
          }
        }
      }
      if (loadingProviders.length > 0) {
        items.push({
          kind: "status",
          id: "models:loading-more",
          message: `Still loading ${loadingProviders.join(", ")}…`,
        });
      }
    }
    return items;
  }, [
    expandedProviders,
    loadingProviders,
    modelGroups,
    providersQuery.isError,
    providersQuery.isPending,
    pickerSearch,
    pickerSearching,
    profilesQuery.data,
    profilesQuery.isPending,
  ]);

  const toggleProvider = (provider: string) => {
    setExpandedProviders((current) => {
      const next = new Set(current);
      if (next.has(provider)) {
        next.delete(provider);
      } else {
        next.add(provider);
      }
      return next;
    });
  };

  const pickFromModal = (pick: RememberedPick) => {
    const row = pickerRow;
    setPickerRow(null);
    if (row) agentMutation.mutate({ row, pick });
  };

  const renderPickerItem = ({ item }: { item: PickerItem }) => {
    if (item.kind === "section") {
      return <Text style={styles.pickerSection}>{item.title}</Text>;
    }
    if (item.kind === "status") {
      return (
        <Text style={[styles.metadata, { paddingHorizontal: 4, paddingVertical: 8 }]}>
          {item.message}
        </Text>
      );
    }
    if (item.kind === "provider") {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${item.expanded ? "Collapse" : "Expand"} the ${item.group.provider} models`}
          accessibilityState={{ expanded: item.expanded }}
          onPress={() => toggleProvider(item.group.provider)}
          style={({ pressed }) => [styles.profileRow, pressed && styles.refreshPressed]}
        >
          <Icon
            name={item.expanded ? "ChevronDown" : "ChevronRight"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
          <View style={styles.profileBody}>
            <Text style={styles.profileName}>{item.group.provider}</Text>
          </View>
          <Text style={styles.pickerCount}>{item.group.models.length} models</Text>
        </Pressable>
      );
    }
    if (item.kind === "model") {
      const isChecked =
        checkedModel?.provider === item.provider && checkedModel?.model === item.model.id;
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Start with ${item.provider} ${item.model.label}`}
          onPress={() =>
            pickFromModal({ kind: "model", provider: item.provider, model: item.model.id })
          }
          style={({ pressed }) => [
            styles.profileRow,
            styles.modelIndent,
            pressed && styles.refreshPressed,
          ]}
        >
          <View style={styles.profileBody}>
            <Text style={styles.profileName}>{item.model.label}</Text>
            <Text style={styles.metadata}>{item.model.id}</Text>
          </View>
          {isChecked ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
        </Pressable>
      );
    }
    const isChecked = checkedProfile?.name === item.profile.name;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Start with profile ${item.profile.name}`}
        onPress={() => pickFromModal({ kind: "profile", name: item.profile.name })}
        style={({ pressed }) => [styles.profileRow, pressed && styles.refreshPressed]}
      >
        <View style={styles.profileBody}>
          <Text style={styles.profileName}>{item.profile.name}</Text>
          <Text style={styles.metadata}>
            {item.profile.provider}
            {item.profile.model ? ` · ${item.profile.model}` : ""}
          </Text>
        </View>
        {isChecked ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
      </Pressable>
    );
  };

  return (
    <View style={styles.screen} onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}>
      <FlatList
        contentContainerStyle={styles.content}
        data={sortedRows}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={header}
        ListEmptyComponent={
          isPending ? (
            <ActivityIndicator color={theme.colors.accent} style={styles.spinner} />
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>
                {rows.length === 0 ? "Clear runway" : "Nothing here"}
              </Text>
              <Text style={styles.emptyDetail}>{emptyCopy}</Text>
            </View>
          )
        }
        renderItem={renderRow}
      />
      {data?.warnings.length ? (
        <View style={styles.warning}>
          <Text style={styles.warningText} numberOfLines={2}>
            {data.warnings.length}{" "}
            {data.warnings.length === 1 ? "workspace has" : "workspaces have"} unavailable pull
            request status. Other results are current.
          </Text>
        </View>
      ) : null}
      <Modal
        title={`Choose the agent profile or model for ${pickerRow?.repository ?? ""}`}
        open={pickerRow !== null}
        onOpenChange={(open) => {
          if (!open) setPickerRow(null);
        }}
      >
        <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
          <View style={styles.pickerSearch}>
            <TextInput
              accessibilityLabel="Filter profiles and models"
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setPickerSearch}
              placeholder="Filter profiles and models"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.search}
              value={pickerSearch}
            />
          </View>
          {profilesQuery.isPending ? (
            <ActivityIndicator color={theme.colors.accent} style={styles.spinner} />
          ) : null}
          <SheetFlatList
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={styles.pickerList}
            data={pickerItems}
            keyExtractor={(item) => item.id}
            keyboardShouldPersistTaps="handled"
            renderItem={renderPickerItem}
          />
        </Modal.Content>
      </Modal>
    </View>
  );
}
