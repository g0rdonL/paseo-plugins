import {
  openExternalUrl,
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/react-native";
import { Icon, Modal, FlatList as SheetFlatList } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { profileMemory, type RememberedPick } from "../shared/profile-memory";
import { acknowledgeViewerScope } from "../shared/viewer-scope";
import {
  agentActionFor,
  agentActionHint,
  agentStartLabel,
  BUCKET_TITLES,
  BUCKETS,
  buildAgentPrompt,
  checkSummary,
  defaultAgentProfile,
  filterPickerProfiles,
  filterProviderGroups,
  formatAge,
  hasActiveAgent,
  loadProviderModelGroups,
  matchesRow,
  modelAgentConfig,
  openPullRequestUrl,
  type ProviderModel,
  type ProviderModelGroup,
  profileAgentConfig,
  type RadarBucket,
  type RadarRow,
  resolveAgentStart,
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
import { SortControls } from "./sort-controls";
import { useRadar } from "./use-radar";
import { revealFocusedChip } from "./web";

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

type PickerProfile = { id: string; name: string; provider: string; model?: string };

type PickerItem =
  | { kind: "profile"; id: string; profile: PickerProfile }
  | { kind: "provider"; id: string; group: ProviderModelGroup; expanded: boolean }
  | { kind: "model"; id: string; provider: string; model: ProviderModel }
  | { kind: "section"; id: string; title: string }
  | { kind: "status"; id: string; message: string };

export function PrRadar({
  theme,
  layout: hostLayout,
  host,
  navigation,
  params = {},
}: PluginSurfaceProps & { params?: Record<string, string> }) {
  const queryClient = useQueryClient();
  const acknowledgeUpdates = useRpc(acknowledgeViewerScope);
  const parsed = parseRadarParams(params);
  // The host's compact flag follows the window, so a pane narrower than the window (the screen
  // sits beside a sidebar) kept the wide card. Measure the radar's own width as well.
  const [narrow, setNarrow] = useState(false);
  const layout = { ...hostLayout, compact: hostLayout.compact || narrow };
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
  const [sortKey, setSortKey] = useState<SortKey>("attention");
  const [search, setSearch] = useState("");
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
  // A fresh object per copy re-arms the reset timer; the effect cleanup cancels it on re-copy and unmount.
  const [copied, setCopied] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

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
      const profiles = config.agentProfiles ?? [];
      const start = resolveAgentStart(profiles, pick);
      if (!start) {
        throw new Error("Configure an agent profile in Paseo before starting an agent.");
      }
      const agentOptions = {
        config:
          start.kind === "model"
            ? modelAgentConfig(start.provider, start.model)
            : profileAgentConfig(start.profile),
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
      if (memory.status === "ready") {
        const remembered: RememberedPick =
          start.kind === "model"
            ? { kind: "model", provider: start.provider, model: start.model }
            : { kind: "profile", name: start.profile.name };
        void memory.save(
          { ...memory.values, [row.repository.toLowerCase()]: remembered },
          memory.revision,
        );
      }
      return `Started ${agentStartLabel(start)} for ${row.repository}#${row.number ?? "PR"}.`;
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
  const modelsQuery = useQuery({
    queryKey: ["pr-radar-provider-models", host.id],
    queryFn: () => loadProviderModelGroups(paseo.providers),
    // Models load lazily with the picker, same as profiles.
    enabled: pickerRow !== null,
    staleTime: 60_000,
  });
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
    const gutter = layout.compact ? 14 : 24;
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
        paddingTop: layout.compact ? 18 : 28,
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
      heroTitle: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 28 : 38,
        lineHeight: layout.compact ? 32 : 42,
        fontWeight: "800" as const,
        letterSpacing: -1.2,
      },
      heroDetail: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 18 },
      summary: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        gap: 1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.border,
        borderRadius: 12,
        overflow: "hidden" as const,
      },
      metric: {
        flex: 1,
        paddingHorizontal: layout.compact ? 13 : 16,
        paddingVertical: layout.compact ? 10 : 14,
        backgroundColor: theme.colors.surface1,
        flexDirection: layout.compact ? ("row" as const) : ("column" as const),
        alignItems: layout.compact ? ("center" as const) : ("flex-start" as const),
        justifyContent: "space-between" as const,
        gap: 3,
      },
      metricValue: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 22 : 30,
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
      // Filter chips stay on one line and scroll sideways instead of wrapping.
      chipScroller: { flexGrow: 0 },
      chipRow: { flexDirection: "row" as const, gap: 7, paddingRight: 6 },
      chip: {
        minHeight: 32,
        justifyContent: "center" as const,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderColor: mutedBorder,
        borderRadius: 16,
      },
      chipActive: {
        backgroundColor: theme.colors.foreground,
        borderColor: theme.colors.foreground,
      },
      chipText: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" as const },
      chipTextActive: { color: theme.colors.surface0 },
      search: {
        minHeight: 40,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        fontSize: 14,
      },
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
        minHeight: layout.compact ? 152 : 122,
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
        minHeight: 28,
        justifyContent: "center" as const,
        paddingHorizontal: 8,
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
      title: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 15 : 16,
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
        paddingLeft: layout.compact ? 0 : 12,
        paddingTop: layout.compact ? 4 : 0,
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
  }, [layout.compact, theme]);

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
    setCopied(null);
    try {
      await copyText(row.url);
      setOpenError(null);
      setCopied({ id: row.id });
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
          style={({ pressed }) => [
            styles.action,
            styles.actionPrimary,
            pressed && styles.refreshPressed,
          ]}
        >
          <Text style={[styles.actionText, styles.actionPrimaryText]}>Open PR</Text>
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
            {item.isDraft ? <Text style={styles.badge}>DRAFT</Text> : null}
            {item.authorKind === "bot" ? <Text style={styles.badge}>BOT</Text> : null}
            {item.isSecurity ? <Text style={styles.badge}>SECURITY</Text> : null}
            {isStale ? <Text style={styles.badge}>STALE</Text> : null}
          </View>
          <Text style={styles.title} numberOfLines={2} ellipsizeMode="tail">
            {item.title}
          </Text>
          <View style={styles.reasonLine}>
            <View style={[styles.reasonDot, { backgroundColor: color }]} />
            <Text style={styles.reason}>{item.reason}</Text>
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
          {layout.compact ? actions : null}
        </View>
        {layout.compact ? null : actions}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Copy link to pull request ${item.repository} ${item.number ?? ""}`}
          onPress={() => void copyPrLink(item)}
          style={({ pressed }) => [styles.copyButton, pressed && styles.refreshPressed]}
        >
          <Text style={styles.copyText} accessibilityLiveRegion="polite">
            {copied?.id === item.id ? "Copied" : "Copy link"}
          </Text>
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
  const summaryMetrics = [
    { label: "Action now", value: counts["needs-you"] },
    { label: "Ready", value: counts.ready },
    { label: "Handled", value: counts["being-handled"] },
    { label: "Waiting", value: counts.waiting },
    { label: "Updates", value: viewerData?.updates ?? 0 },
    { label: "Agent PRs", value: activeCount },
  ];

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
      <Text style={styles.heroTitle}>Know what moves next.</Text>
      <Text style={styles.heroDetail}>{totalCopy}</Text>
      {focusedPr ? <Text style={styles.heroDetail}>Focused PR: {focusedPr}</Text> : null}
      {data?.truncated ? <Text style={styles.warningText}>{DIRECTORY_PARTIAL}</Text> : null}
      {rawRows.length > VIEWER_URL_LIMIT ? (
        <Text style={styles.warningText}>{LOOKUP_CAPPED}</Text>
      ) : null}
      <View accessibilityRole="summary" style={styles.summary}>
        {summaryMetrics.map(({ label, value }) => (
          <View key={label} style={styles.metric}>
            <Text style={styles.metricValue}>{value}</Text>
            <Text style={styles.metricLabel}>{label}</Text>
          </View>
        ))}
      </View>
      <ScrollView
        accessibilityRole="tablist"
        horizontal
        onFocus={revealFocusedChip}
        showsHorizontalScrollIndicator={false}
        style={styles.chipScroller}
        contentContainerStyle={styles.chipRow}
      >
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{
            selected: selected === null && !activeOnly && !savedView && !focusedPr,
          }}
          onPress={() => setFilter(null)}
          style={[
            styles.chip,
            selected === null && !activeOnly && !savedView && !focusedPr && styles.chipActive,
          ]}
        >
          <Text
            style={[
              styles.chipText,
              selected === null && !activeOnly && !savedView && !focusedPr && styles.chipTextActive,
            ]}
          >
            All {rows.length}
          </Text>
        </Pressable>
        {BUCKETS.map((bucket) => (
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: selected === bucket }}
            key={bucket}
            onPress={() => setFilter(bucket)}
            style={[styles.chip, selected === bucket && styles.chipActive]}
          >
            <Text style={[styles.chipText, selected === bucket && styles.chipTextActive]}>
              {BUCKET_TITLES[bucket]} {counts[bucket]}
            </Text>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: activeOnly }}
          onPress={() => setFilter("active")}
          style={[styles.chip, activeOnly && styles.chipActive]}
        >
          <Text style={[styles.chipText, activeOnly && styles.chipTextActive]}>
            Active agents {activeCount}
          </Text>
        </Pressable>
        {(Object.keys(SAVED_VIEW_TITLES) as SavedView[]).map((view) => (
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: savedView === view }}
            key={view}
            onPress={() => setFilter(view)}
            style={[styles.chip, savedView === view && styles.chipActive]}
          >
            <Text style={[styles.chipText, savedView === view && styles.chipTextActive]}>
              {SAVED_VIEW_TITLES[view]} {savedViewCounts[view]}
            </Text>
          </Pressable>
        ))}
        {([7, 30, 90] as const).map((days) => (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: windowDays === days }}
            key={days}
            onPress={() => setWindowDays(days)}
            style={[styles.chip, windowDays === days && styles.chipActive]}
          >
            <Text style={[styles.chipText, windowDays === days && styles.chipTextActive]}>
              {days}d
            </Text>
          </Pressable>
        ))}
      </ScrollView>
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
      <SortControls sortKey={sortKey} onSort={setSortKey} styles={styles} />
      {viewerData ? (
        <View style={{ gap: 7 }}>
          <Text style={styles.heroDetail}>
            {viewerData.coverageNote}
            {viewerData.truncated ? " Results reached the 100-item inbox cap." : ""}
          </Text>
          {viewerData.updates > 0 ? (
            <Text style={styles.heroDetail}>
              These are PR state changes detected in the {windowDays}-day view. Marking them seen
              only clears PR Radar badges; it does not change GitHub notifications or pull requests.
            </Text>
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
      : defaultAgentProfile(pickerProfiles, pickerRemembered?.name ?? null);
  const checkedModel = pickerRemembered?.kind === "model" ? pickerRemembered : null;
  const pickerSearching = pickerSearch.trim().length > 0;
  const pickerItems = useMemo<PickerItem[]>(() => {
    const items: PickerItem[] = [];
    const profiles = filterPickerProfiles(profilesQuery.data ?? [], pickerSearch);
    const groups = filterProviderGroups(modelsQuery.data ?? [], pickerSearch);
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
    if (modelsQuery.isPending) {
      items.push({ kind: "status", id: "models:loading", message: "Loading models…" });
    } else if (modelsQuery.isError) {
      items.push({
        kind: "status",
        id: "models:error",
        message: "Could not load the provider models.",
      });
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
    }
    return items;
  }, [
    expandedProviders,
    modelsQuery.data,
    modelsQuery.isError,
    modelsQuery.isPending,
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
    <View
      style={styles.screen}
      onLayout={(event) => setNarrow(event.nativeEvent.layout.width < NARROW_PANE_WIDTH)}
    >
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
