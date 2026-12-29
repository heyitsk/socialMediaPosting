import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { MediaFitDialog } from "@/components/media-fit-dialog";
import { MediaFitPreview, type PreviewTile } from "@/components/media-fit-preview";
import { MediaPicker, useMediaUploads } from "@/components/media-picker";
import { PlatformMark } from "@/components/platform-mark";
import { PostGroupCard } from "@/components/post-group-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api, apiErrorMessage } from "@/lib/api";
import type { components } from "@/lib/api-schema";
import { defaultTileFit, effectiveRatio, mediaFitsFor, type TileFit } from "@/lib/media-fit";
import { formatBytes, isVideoFile } from "@/lib/media-upload";
import {
  CONTENT_KIND_LABELS,
  CONTENT_KINDS,
  type ContentKind,
  captionLength,
  countHashtags,
  formatRatio,
  MEDIA_TYPE_LABELS,
  type MediaType,
  PLATFORM_LABELS,
  type PlatformCapabilities,
  type PostGroupValidationError,
  ratioWithin,
  type SurfaceFit,
  YOUTUBE_CATEGORIES,
  YOUTUBE_PRIVACY_OPTIONS,
  YOUTUBE_TITLE_MAX,
  type YouTubeOptions,
} from "@/lib/posting";
import { AUTO_DELAY_MS, formatWhen, pausedText, usePostingLimits } from "@/lib/posting-limits";
import { useWorkspaceId } from "@/lib/session";
import { trackEvent } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

type Account = components["schemas"]["ConnectedAccountSummary"];

// The backend accepts 1 minute ahead (time spent on the form after picking);
// asking for 2 here keeps a quick submit from bouncing. websitePlan.md §10.6.
const MIN_SCHEDULE_LEAD_MS = 2 * 60_000;
const MAX_SCHEDULE_AHEAD_MS = 90 * 24 * 60 * 60_000;

// Per-account settings. Kept for every account ever ticked, so unticking and
// re-ticking one doesn't lose what was typed.
interface TargetSettings {
  overrideCaption: boolean;
  caption: string;
  youtubeMediaType: "VIDEO" | "SHORTS";
  youtubeTitle: string;
  youtubePrivacy: YouTubeOptions["privacyStatus"];
  youtubeCategoryId: YouTubeOptions["categoryId"];
  youtubeMadeForKids: boolean;
  youtubeTags: string;
}

const DEFAULT_SETTINGS: TargetSettings = {
  overrideCaption: false,
  caption: "",
  youtubeMediaType: "VIDEO",
  youtubeTitle: "",
  youtubePrivacy: "private",
  youtubeCategoryId: "22",
  youtubeMadeForKids: false,
  youtubeTags: "",
};

interface Problem {
  message: string;
  // Not filled in yet, as opposed to filled in wrong.
  missing?: boolean;
}

// datetime-local wants local time without a zone.
function toLocalInputValue(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function ComposerPage() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceId() ?? "";

  const {
    data: accounts,
    isPending,
    isError,
  } = useQuery({
    queryKey: ["integrations", workspaceId],
    enabled: !!workspaceId,
    queryFn: async () => {
      const { data, error } = await api.GET("/api/workspaces/{workspaceId}/integrations", {
        params: { path: { workspaceId } },
      });
      if (error) throw error;
      return data;
    },
  });

  const { data: capabilities } = useQuery({
    queryKey: ["capabilities"],
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const { data, error } = await api.GET("/api/capabilities");
      if (error) throw error;
      return data;
    },
  });

  // A new key per composed post: resubmitting the same one (double click,
  // retry after a network drop) returns the group already created.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [kind, setKind] = useState<ContentKind | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [settings, setSettings] = useState<Record<string, TargetSettings>>({});
  const [caption, setCaption] = useState("");
  const media = useMediaUploads(workspaceId);
  const [scheduleMode, setScheduleMode] = useState<"now" | "later">("now");
  const [scheduledAt, setScheduledAt] = useState("");
  const [serverErrors, setServerErrors] = useState<PostGroupValidationError | null>(null);
  const [resultGroupId, setResultGroupId] = useState<string | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  // Per-platform crop/pad, by preview tile key; tiles not in here use their
  // default. Accounts in `customized` have a tile of their own.
  const [tileFits, setTileFits] = useState<Record<string, TileFit>>({});
  const [customized, setCustomized] = useState<string[]>([]);
  // The tile whose Adjust dialog is open.
  const [adjusting, setAdjusting] = useState<string | null>(null);

  const { byAccount: limits } = usePostingLimits(workspaceId);

  const capabilitiesByPlatform = new Map(
    capabilities?.platforms.map((platform) => [platform.platform, platform]) ?? [],
  );
  const settingsFor = (id: string) => settings[id] ?? DEFAULT_SETTINGS;
  const updateSettings = (id: string, patch: Partial<TargetSettings>) =>
    setSettings((all) => ({ ...all, [id]: { ...(all[id] ?? DEFAULT_SETTINGS), ...patch } }));

  // Why an account can't take this post, or null if it can.
  function unavailableReason(account: Account): string | null {
    const platformCapabilities = capabilitiesByPlatform.get(account.platform);
    if (!platformCapabilities)
      return `Posting to ${PLATFORM_LABELS[account.platform]} isn't supported yet`;
    if (account.needsReconnect) return "Reconnect this account on the Dashboard first";
    if (kind && !platformCapabilities.mediaTypes.some((option) => option.kind === kind)) {
      return `${PLATFORM_LABELS[account.platform]} doesn't support ${CONTENT_KIND_LABELS[kind].toLowerCase()} posts`;
    }
    // Posting limits (websitePlan.md §13.8). The backend has the last word;
    // this only hides accounts it would certainly refuse.
    const limit = limits.get(account.id);
    if (limit?.cooldown) {
      // Scheduling for after the pause ends is fine.
      const at =
        scheduleMode === "later" && scheduledAt ? new Date(scheduledAt).getTime() : Date.now();
      if (at < Date.parse(limit.cooldown.until)) return pausedText(limit);
    }
    if (limit && scheduleMode === "now") {
      if (limit.nextFreeAt === null) return "No free posting slot in the next 7 days";
      if (Date.parse(limit.nextFreeAt) > Date.now() + AUTO_DELAY_MS)
        return `Posting limit reached — the next free slot is ${formatWhen(limit.nextFreeAt)}. Schedule the post for then`;
    }
    return null;
  }

  const allAccounts = accounts ?? [];
  const selectedAccounts = allAccounts.filter(
    (account) => selectedIds.includes(account.id) && unavailableReason(account) === null,
  );

  function chooseKind(next: ContentKind) {
    setKind(next);
    // Keep uploads the new kind can still use; delete the rest.
    if (next === "TEXT") media.keepOnly(() => false);
    else {
      const video = next === "VIDEO";
      const single = next !== "CAROUSEL";
      media.keepOnly((item, index) => isVideoFile(item.file) === video && (!single || index === 0));
    }
    setServerErrors(null);
    // Drop accounts that can't take the new kind rather than silently
    // keeping them out of the post.
    setSelectedIds((ids) =>
      ids.filter((id) => {
        const account = allAccounts.find((candidate) => candidate.id === id);
        const platformCapabilities = account && capabilitiesByPlatform.get(account.platform);
        return platformCapabilities?.mediaTypes.some((option) => option.kind === next) ?? false;
      }),
    );
  }

  const toggleAccount = (id: string) =>
    setSelectedIds((ids) =>
      ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id],
    );

  const mediaItems = kind === "TEXT" || kind === null ? [] : media.items;
  const mediaAssetIds = mediaItems.flatMap((item) =>
    item.status === "ready" && item.assetId ? [item.assetId] : [],
  );
  // Read from the local file first, so the Shorts and aspect-ratio checks
  // don't wait for the upload.
  const videoShape = kind === "VIDEO" ? (mediaItems[0]?.shape ?? null) : null;

  // What the account's workflow is sent for this kind (YouTube: the user's
  // Video/Short pick), and how that surface shows media.
  function mediaTypeFor(account: Account): MediaType | null {
    if (account.platform === "YOUTUBE" && kind === "VIDEO")
      return settingsFor(account.id).youtubeMediaType;
    return (
      capabilitiesByPlatform
        .get(account.platform)
        ?.mediaTypes.find((option) => option.kind === kind)?.mediaTypes[0] ?? null
    );
  }
  function fitFor(account: Account): SurfaceFit | null {
    const mediaType = mediaTypeFor(account);
    return (
      capabilities?.surfaces.find(
        (surface) => surface.platform === account.platform && surface.mediaType === mediaType,
      ) ?? null
    );
  }

  // One preview tile per platform + media type, shared by its accounts —
  // unless an account was customized, which then gets a tile of its own
  // (websitePlan.md §12.9).
  const tileKeyFor = (account: Account, surface: SurfaceFit) =>
    customized.includes(account.id)
      ? `account:${account.id}`
      : `${surface.platform}:${surface.mediaType}`;
  const tileFitFor = (key: string, surface: SurfaceFit): TileFit =>
    tileFits[key] ?? defaultTileFit(surface, mediaItems);

  const tilesByKey = new Map<string, PreviewTile>();
  for (const account of selectedAccounts) {
    const surface = fitFor(account);
    if (!surface) continue;
    const key = tileKeyFor(account, surface);
    const tile = tilesByKey.get(key) ?? {
      key,
      surface,
      fit: tileFitFor(key, surface),
      accounts: [],
      customized: key.startsWith("account:"),
    };
    tile.accounts.push({ id: account.id, name: account.accountName });
    tilesByKey.set(key, tile);
  }
  const tiles = [...tilesByKey.values()];
  const tileFor = (account: Account) =>
    tiles.find((tile) => tile.accounts.some((member) => member.id === account.id)) ?? null;
  const adjustingTile = tiles.find((tile) => tile.key === adjusting) ?? null;

  // Starts from what the account's shared tile has now.
  const customize = (accountId: string) => {
    const account = selectedAccounts.find((candidate) => candidate.id === accountId);
    const surface = account && fitFor(account);
    if (!account || !surface) return;
    const shared = `${surface.platform}:${surface.mediaType}`;
    setTileFits((all) => ({ ...all, [`account:${accountId}`]: tileFitFor(shared, surface) }));
    setCustomized((ids) => [...ids, accountId]);
  };
  const resetCustomized = (accountId: string) => {
    setCustomized((ids) => ids.filter((id) => id !== accountId));
    setTileFits(({ [`account:${accountId}`]: _dropped, ...rest }) => rest);
  };

  // --- Validation (mirrors the backend's; the backend has the final say) ---

  // "Not filled in yet" problems (missing: true) stay hidden until the first
  // submit attempt — otherwise a fresh form, or the one just cleared after a
  // successful post, is covered in red before the user has typed anything.
  // Wrong input (too long, landscape Short, ...) shows as soon as it's typed.
  // Both block the submit.
  const groupProblems: Problem[] = [];
  if (kind === "CAROUSEL" && mediaItems.length < 2)
    groupProblems.push({ message: "Add at least 2 images", missing: true });
  if ((kind === "IMAGE" || kind === "STORY") && mediaItems.length === 0)
    groupProblems.push({ message: "Add an image", missing: true });
  if (kind === "VIDEO" && mediaItems.length === 0)
    groupProblems.push({ message: "Add a video", missing: true });
  if (mediaItems.some((item) => item.status === "uploading"))
    groupProblems.push({ message: "Wait for the uploads to finish", missing: true });
  if (mediaItems.some((item) => item.status === "error"))
    groupProblems.push({ message: "Retry or remove the files that failed to upload" });
  if (scheduleMode === "later") {
    const at = new Date(scheduledAt);
    if (!scheduledAt || Number.isNaN(at.getTime()))
      groupProblems.push({ message: "Pick a date and time", missing: true });
    else if (at.getTime() - Date.now() < MIN_SCHEDULE_LEAD_MS)
      groupProblems.push({ message: "Schedule at least 2 minutes from now" });
    else if (at.getTime() - Date.now() > MAX_SCHEDULE_AHEAD_MS)
      groupProblems.push({ message: "Posts can be scheduled at most 90 days ahead" });
  }

  function targetProblemsFor(
    account: Account,
    platformCapabilities: PlatformCapabilities,
  ): Problem[] {
    const errors: Problem[] = [];
    const own = settingsFor(account.id);
    const effectiveCaption = (own.overrideCaption ? own.caption : caption).trim();
    const label = PLATFORM_LABELS[account.platform];
    if (effectiveCaption === "") errors.push({ message: "Caption is empty", missing: true });
    const length = captionLength(effectiveCaption);
    if (length > platformCapabilities.captionLimit) {
      errors.push({
        message: `Caption is ${length} characters — ${label} allows ${platformCapabilities.captionLimit}`,
      });
    }
    if (
      account.platform === "INSTAGRAM" &&
      capabilities &&
      countHashtags(effectiveCaption) > capabilities.instagramMaxHashtags
    ) {
      errors.push({
        message: `Instagram allows at most ${capabilities.instagramMaxHashtags} hashtags`,
      });
    }
    if (kind === "CAROUSEL") {
      const { min, max } = platformCapabilities.carousel;
      if (mediaItems.length >= 2 && (mediaItems.length < min || mediaItems.length > max))
        errors.push({ message: `${label} carousels take ${min}-${max} images` });
    }
    const maxVideoBytes = platformCapabilities.videoMaxBytes;
    if (kind === "VIDEO" && maxVideoBytes) {
      for (const item of mediaItems) {
        if (item.file.size > maxVideoBytes)
          errors.push({
            message: `${label} doesn't support videos over ${maxVideoBytes / 1024 / 1024} MB — ${item.file.name} is ${formatBytes(item.file.size)}`,
          });
      }
    }
    // Shapes the platform's API refuses (websitePlan.md §12.2), after any crop
    // or pad. Instagram's JPEG-only rule is handled by the backend converting.
    const tile = tileFor(account);
    const accepted = tile?.surface.accepted;
    if (tile && accepted) {
      const outside = mediaItems.flatMap((item) => {
        const ratio = effectiveRatio(tile.fit, item);
        return ratio !== null && !ratioWithin(ratio, accepted)
          ? [`${item.file.name} is ${formatRatio(ratio)}`]
          : [];
      });
      if (outside.length > 0) {
        errors.push({
          message: `${label} only takes ${formatRatio(accepted.min)} to ${formatRatio(accepted.max)} ${kind === "VIDEO" ? "videos" : "images"} — ${outside.join(", ")}. Use Adjust under "How it will look" to crop or pad it`,
        });
      }
    }
    if (account.platform === "YOUTUBE") {
      if (own.youtubeTitle.trim() === "")
        errors.push({ message: "Add a video title", missing: true });
      if (/[<>]/.test(own.youtubeTitle)) errors.push({ message: "The title can't contain < or >" });
      if (own.youtubeMediaType === "SHORTS" && videoShape && capabilities) {
        // A landscape video cropped or padded to vertical is fine.
        const video = mediaItems[0];
        const ratio =
          (tile && video && effectiveRatio(tile.fit, video)) ??
          videoShape.width / videoShape.height;
        if (!ratioWithin(ratio, { min: 0, max: 1 }))
          errors.push({
            message: `Can't post as a Short: it's landscape (${videoShape.width}x${videoShape.height}) — Shorts must be vertical or square. Use Adjust to crop or pad it`,
          });
        if (
          videoShape.durationSeconds != null &&
          videoShape.durationSeconds > capabilities.shortsMaxDurationSeconds
        )
          errors.push({
            message: `Can't post as a Short: it's ${Math.round(videoShape.durationSeconds)}s long — Shorts can be at most ${capabilities.shortsMaxDurationSeconds}s`,
          });
      }
    }
    return errors;
  }

  const shown = (problems: Problem[]) =>
    problems
      .filter((problem) => submitAttempted || !problem.missing)
      .map((problem) => problem.message);
  const groupErrors = shown(groupProblems);

  let clientBlocked = groupProblems.length > 0;
  const targetErrors = new Map<string, string[]>();
  for (const account of selectedAccounts) {
    const platformCapabilities = capabilitiesByPlatform.get(account.platform);
    if (!platformCapabilities) continue;
    const problems = targetProblemsFor(account, platformCapabilities);
    if (problems.length > 0) clientBlocked = true;
    const errors = shown(problems);
    // Rejections from the last submit, until the next one (the backend also
    // checks things the browser can't, like ffprobe on the uploaded video).
    const fromServer = serverErrors?.targets.find(
      (target) => target.connectedAccountId === account.id,
    )?.errors;
    const merged = [...new Set([...errors, ...(fromServer ?? [])])];
    if (merged.length > 0) targetErrors.set(account.id, merged);
  }
  // Blocking, with a one-click way out (websitePlan.md §10.1 decision 3).
  const deselectInvalid = () => {
    setSelectedIds((ids) => ids.filter((id) => !targetErrors.has(id)));
    setServerErrors((current) => current && { ...current, targets: [] });
  };

  // Accounts refused for their posting limit come back with the earliest time
  // they'd take it — the latest of those works for all of them (§13.8).
  const freeTimes = (serverErrors?.targets ?? []).flatMap((target) =>
    target.nextFreeAt && selectedIds.includes(target.connectedAccountId)
      ? [Date.parse(target.nextFreeAt)]
      : [],
  );
  const scheduleForThen = freeTimes.length > 0 ? Math.max(...freeTimes) : null;
  const scheduleAtFreeSlot = () => {
    if (scheduleForThen === null) return;
    // The picker has minute precision; round up so it's never too early.
    setScheduledAt(toLocalInputValue(new Date(Math.ceil(scheduleForThen / 60_000) * 60_000)));
    setScheduleMode("later");
    setServerErrors((current) => current && { ...current, targets: [] });
  };

  // "Post now" accounts that have to wait for their posting pace.
  const now = Date.now();
  const pushedBack =
    scheduleMode === "now"
      ? selectedAccounts.flatMap((account) => {
          const at = limits.get(account.id)?.nextFreeAt;
          return at && Date.parse(at) > now + 30_000 ? [{ account, at }] : [];
        })
      : [];

  const createGroup = useMutation({
    mutationFn: async () => {
      if (!kind) throw new Error("Pick what you're posting");
      const { data, error, response } = await api.POST(
        "/api/workspaces/{workspaceId}/post-groups",
        {
          params: { path: { workspaceId } },
          body: {
            idempotencyKey,
            contentKind: kind,
            caption,
            mediaAssetIds,
            scheduledFor:
              scheduleMode === "later" ? new Date(scheduledAt).toISOString() : undefined,
            targets: selectedAccounts.map((account) => {
              const own = settingsFor(account.id);
              return {
                connectedAccountId: account.id,
                captionOverride: own.overrideCaption ? own.caption : undefined,
                mediaFits: (() => {
                  const tile = tileFor(account);
                  return tile ? mediaFitsFor(tile.fit, mediaItems) : [];
                })(),
                mediaType: account.platform === "YOUTUBE" ? own.youtubeMediaType : undefined,
                youtubeOptions:
                  account.platform === "YOUTUBE"
                    ? {
                        title: own.youtubeTitle.trim(),
                        privacyStatus: own.youtubePrivacy,
                        categoryId: own.youtubeCategoryId,
                        madeForKids: own.youtubeMadeForKids,
                        tags: own.youtubeTags
                          .split(",")
                          .map((tag) => tag.trim())
                          .filter((tag) => tag !== ""),
                      }
                    : undefined,
              };
            }),
          },
        },
      );
      if (error || !data) throw error ?? new Error("Empty response");
      return { group: data, created: response.status === 201 };
    },
    onMutate: () => setServerErrors(null),
    onSuccess: ({ group, created }) => {
      queryClient.setQueryData(["post-group", workspaceId, group.id], group);
      queryClient.invalidateQueries({ queryKey: ["post-groups", workspaceId] });
      queryClient.invalidateQueries({ queryKey: ["posting-limits", workspaceId] });
      setResultGroupId(group.id);
      trackEvent("post_group_created", {
        kind: group.contentKind,
        targets: String(group.targets.length),
        scheduled: String(Boolean(group.scheduledFor)),
      });
      // "Post now" targets the limiter pushed back wait as SCHEDULED.
      const waiting = group.scheduledFor
        ? 0
        : group.targets.filter((target) => target.status === "SCHEDULED").length;
      if (!created) toast.info("That post was already submitted — showing its status");
      else if (group.scheduledFor) toast.success("Post scheduled");
      else if (waiting > 0)
        toast.success(
          `Posting — ${waiting} ${waiting === 1 ? "account waits" : "accounts wait"} for a safe gap after their last post`,
        );
      else toast.success(`Posting to ${group.targets.length} accounts…`);
      // Ready for the next post; keep the account picks, which are often reused.
      setIdempotencyKey(crypto.randomUUID());
      setCaption("");
      media.clear();
      setSettings({});
      setTileFits({});
      setCustomized([]);
      setScheduleMode("now");
      setScheduledAt("");
      setSubmitAttempted(false);
    },
    onError: (err) => {
      const refused = !!err && typeof err === "object" && "targets" in err;
      trackEvent("post_group_create_failed", { reason: refused ? "targets_refused" : "error" });
      if (refused) {
        setServerErrors(err as unknown as PostGroupValidationError);
        toast.error("Some accounts can't take this post — see below");
      } else {
        toast.error(
          apiErrorMessage(err, err instanceof Error ? err.message : "Failed to create the post"),
        );
      }
    },
  });

  const { data: resultGroup } = useQuery({
    queryKey: ["post-group", workspaceId, resultGroupId],
    enabled: !!resultGroupId,
    queryFn: async () => {
      const { data, error } = await api.GET("/api/workspaces/{workspaceId}/post-groups/{groupId}", {
        params: { path: { workspaceId, groupId: resultGroupId ?? "" } },
      });
      if (error) throw error;
      return data;
    },
    // Fast while any account is sending — the group reads SCHEDULED when one
    // account was pushed back by its posting limit, even if others are
    // sending now. Slow while a "post now" still has an account waiting for
    // its slot (at most an hour); a real scheduled post needs no polling.
    refetchInterval: (query) => {
      const group = query.state.data;
      if (!group) return false;
      if (group.targets.some((target) => target.status === "PROCESSING")) return 3000;
      if (!group.scheduledFor && group.targets.some((target) => target.status === "SCHEDULED"))
        return 30_000;
      return false;
    },
  });

  // Clickable even with problems left, so the click can reveal what's missing.
  const canSubmit =
    !!kind && selectedAccounts.length > 0 && !createGroup.isPending && !!capabilities;

  function submit() {
    setSubmitAttempted(true);
    if (!clientBlocked) createGroup.mutate();
  }

  // The tightest caption limit among the picks, for the shared counter.
  const tightest = selectedAccounts
    .map((account) => ({
      label: PLATFORM_LABELS[account.platform],
      limit: capabilitiesByPlatform.get(account.platform)?.captionLimit ?? Infinity,
      overridden: settingsFor(account.id).overrideCaption,
    }))
    .filter((pick) => !pick.overridden)
    .sort((a, b) => a.limit - b.limit)[0];

  const submitLabel = createGroup.isPending
    ? "Submitting…"
    : `${scheduleMode === "later" ? "Schedule" : "Post"} to ${selectedAccounts.length} ${
        selectedAccounts.length === 1 ? "account" : "accounts"
      }`;

  return (
    <div className="flex max-w-4xl flex-col gap-8">
      <div>
        <p className="text-sm font-medium text-primary">Publishing workspace</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight">Create a post</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          Write once and publish to several connected accounts, now or on a schedule.
        </p>
      </div>

      {resultGroup && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold">Latest post</h2>
            <Button variant="ghost" size="sm" onClick={() => setResultGroupId(null)}>
              Dismiss
            </Button>
          </div>
          <PostGroupCard group={resultGroup} workspaceId={workspaceId} />
        </div>
      )}

      <Card className="overflow-hidden">
        <CardHeader className="border-b bg-muted/20">
          <CardTitle className="text-base">New post</CardTitle>
          <p className="text-sm text-muted-foreground">
            Pick a format, choose accounts, then add content and publishing options.
          </p>
        </CardHeader>

        <CardContent className="p-0">
          <div className="divide-y">
            <section className="space-y-4 p-6">
              <SectionHeading
                step="1"
                eyebrow="Format"
                title="What are you posting?"
                description="The format decides which accounts can take the post."
              />
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                {CONTENT_KINDS.map((option) => (
                  <button
                    key={option.kind}
                    type="button"
                    onClick={() => chooseKind(option.kind)}
                    className={cn(
                      "flex flex-col items-start rounded-lg border p-3 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/40",
                      kind === option.kind && "border-primary bg-primary/5 ring-1 ring-primary",
                    )}
                  >
                    <span className="font-medium">{option.label}</span>
                    <span className="text-xs text-muted-foreground">{option.description}</span>
                  </button>
                ))}
              </div>
            </section>

            {kind && (
              <section className="space-y-4 p-6">
                <SectionHeading
                  step="2"
                  eyebrow="Accounts"
                  title="Choose where to publish"
                  description="Select one or more connected accounts."
                />
                {isPending && (
                  <div className="flex items-center gap-3">
                    <div className="size-2.5 animate-pulse rounded-full bg-primary" />
                    <p className="text-sm text-muted-foreground">Loading connected accounts…</p>
                  </div>
                )}
                {isError && (
                  <p className="text-sm font-medium text-destructive">
                    Could not load connected accounts.
                  </p>
                )}
                {!isPending && !isError && allAccounts.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Connect an account from the Dashboard before posting.
                  </p>
                )}
                <div className="grid gap-2 sm:grid-cols-2">
                  {allAccounts.map((account) => {
                    const reason = unavailableReason(account);
                    const checked = selectedIds.includes(account.id) && reason === null;
                    return (
                      <label
                        key={account.id}
                        className={cn(
                          "flex items-center gap-3 rounded-lg border p-3 text-sm transition-colors",
                          reason
                            ? "cursor-not-allowed opacity-60"
                            : "cursor-pointer hover:bg-muted",
                          checked && "border-primary bg-primary/5",
                        )}
                      >
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          checked={checked}
                          disabled={reason !== null}
                          onChange={() => toggleAccount(account.id)}
                        />
                        <PlatformMark platform={account.platform} className="size-9" />
                        <span className="min-w-0">
                          <span className="block text-xs font-medium text-muted-foreground">
                            {PLATFORM_LABELS[account.platform]}
                            {account.connectionMethod === "FACEBOOK_PAGE" &&
                              account.platform === "INSTAGRAM" &&
                              " · via Facebook Page"}
                            {account.connectionMethod === "LINKEDIN_PAGE" && " · Page"}
                          </span>
                          <span className="block truncate font-medium">{account.accountName}</span>
                          {reason && (
                            <span className="block text-xs text-muted-foreground">{reason}</span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>
            )}

            {kind && selectedAccounts.length > 0 && (
              <section className="space-y-5 p-6">
                <SectionHeading
                  step="3"
                  eyebrow="Content"
                  title="Write your post"
                  description="Shared by every account unless you override it below."
                />
                <div>
                  <Label htmlFor="caption">Caption</Label>
                  <Textarea
                    id="caption"
                    className="mt-2 resize-y"
                    value={caption}
                    onChange={(e) => setCaption(e.target.value)}
                    placeholder="What do you want to post?"
                    rows={5}
                  />
                  {tightest && Number.isFinite(tightest.limit) && (
                    <p
                      className={cn(
                        "mt-2 text-xs text-muted-foreground",
                        captionLength(caption.trim()) > tightest.limit && "text-destructive",
                      )}
                    >
                      {captionLength(caption.trim())}/{tightest.limit} ({tightest.label} is the
                      strictest you picked)
                    </p>
                  )}
                </div>

                {kind !== "TEXT" && (
                  <div className="space-y-2">
                    <Label>
                      {kind === "VIDEO"
                        ? "Video"
                        : kind === "CAROUSEL"
                          ? "Images (in order)"
                          : "Image"}
                    </Label>
                    <MediaPicker
                      items={mediaItems}
                      video={kind === "VIDEO"}
                      multiple={kind === "CAROUSEL"}
                      onAdd={(files) =>
                        media.add(files, { video: kind === "VIDEO", single: kind !== "CAROUSEL" })
                      }
                      onRemove={media.remove}
                      onRetry={media.retry}
                      onMove={media.move}
                    />
                    {kind === "VIDEO" &&
                      selectedAccounts.some((account) => account.platform === "INSTAGRAM") && (
                        <p className="text-xs text-muted-foreground">
                          Instagram posts videos as Reels.
                        </p>
                      )}
                  </div>
                )}

                {kind !== "TEXT" && mediaItems.length > 0 && tiles.length > 0 && (
                  <div className="space-y-2">
                    <Label>How it will look</Label>
                    <p className="text-xs text-muted-foreground">
                      Each platform shows your media at its own shape. Use Adjust to crop or pad it
                      for one platform — your upload and the other platforms stay as they are.
                    </p>
                    <MediaFitPreview
                      tiles={tiles}
                      items={mediaItems}
                      onAdjust={(tile) => setAdjusting(tile.key)}
                      onCustomize={customize}
                      onReset={resetCustomized}
                    />
                  </div>
                )}
                {adjustingTile && (
                  <MediaFitDialog
                    tile={adjustingTile}
                    items={mediaItems}
                    onClose={() => setAdjusting(null)}
                    onSave={(fit) => {
                      setTileFits((all) => ({ ...all, [adjustingTile.key]: fit }));
                      setAdjusting(null);
                    }}
                  />
                )}
              </section>
            )}

            {kind && selectedAccounts.length > 0 && (
              <section className="space-y-4 bg-muted/10 p-6">
                <SectionHeading
                  step="4"
                  eyebrow="Per account"
                  title="Account settings"
                  description="Override the caption or set platform-specific options."
                />
                <div className="space-y-3">
                  {selectedAccounts.map((account) => (
                    <TargetSettingsPanel
                      key={account.id}
                      account={account}
                      settings={settingsFor(account.id)}
                      onChange={(patch) => updateSettings(account.id, patch)}
                      captionLimit={capabilitiesByPlatform.get(account.platform)?.captionLimit}
                      errors={targetErrors.get(account.id) ?? []}
                      kind={kind}
                    />
                  ))}
                </div>
              </section>
            )}

            {kind && selectedAccounts.length > 0 && (
              <section className="space-y-4 p-6">
                <SectionHeading
                  step="5"
                  eyebrow="Timing"
                  title="When should it go out?"
                  description="Publish right away or pick a time."
                />
                <div className="flex gap-2">
                  {(["now", "later"] as const).map((mode) => (
                    <label
                      key={mode}
                      className={cn(
                        "flex cursor-pointer items-center gap-2 rounded-lg border px-4 py-2.5 text-sm transition-colors hover:bg-muted",
                        scheduleMode === mode && "border-primary bg-primary/5",
                      )}
                    >
                      <input
                        type="radio"
                        className="accent-primary"
                        checked={scheduleMode === mode}
                        onChange={() => setScheduleMode(mode)}
                      />
                      {mode === "now" ? "Post now" : "Schedule"}
                    </label>
                  ))}
                </div>
                {scheduleMode === "later" && (
                  <Input
                    type="datetime-local"
                    className="h-11 max-w-xs"
                    value={scheduledAt}
                    min={toLocalInputValue(new Date(Date.now() + MIN_SCHEDULE_LEAD_MS))}
                    onChange={(e) => setScheduledAt(e.target.value)}
                  />
                )}
                {pushedBack.length > 0 && (
                  <div className="space-y-1 text-xs text-muted-foreground">
                    {pushedBack.map(({ account, at }) => (
                      <p key={account.id}>
                        {PLATFORM_LABELS[account.platform]} · {account.accountName} goes out around{" "}
                        {formatWhen(at)}, to keep a safe gap between its posts.
                      </p>
                    ))}
                  </div>
                )}
              </section>
            )}

            {kind && selectedAccounts.length > 0 && (
              <section className="flex flex-col gap-4 bg-muted/20 p-6">
                {[...groupErrors, ...(serverErrors?.errors ?? [])].map((error) => (
                  <p key={error} className="text-sm text-destructive">
                    {error}
                  </p>
                ))}
                {targetErrors.size > 0 && (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm">
                    <span className="text-destructive">
                      {targetErrors.size} {targetErrors.size === 1 ? "account" : "accounts"} can't
                      take this post — fix them above or leave them out.
                    </span>
                    <Button variant="outline" size="sm" onClick={deselectInvalid}>
                      Deselect invalid accounts
                    </Button>
                    {scheduleForThen !== null && (
                      <Button variant="outline" size="sm" onClick={scheduleAtFreeSlot}>
                        Schedule for {formatWhen(scheduleForThen)}
                      </Button>
                    )}
                  </div>
                )}
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-sm font-medium">
                      Ready to {scheduleMode === "later" ? "schedule" : "post"} to{" "}
                      {selectedAccounts.length}{" "}
                      {selectedAccounts.length === 1 ? "account" : "accounts"}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Each account is published separately — one failing won't block the others.
                    </p>
                  </div>
                  <Button
                    className="w-full sm:w-auto"
                    size="lg"
                    disabled={!canSubmit}
                    onClick={submit}
                  >
                    {submitLabel}
                  </Button>
                </div>
              </section>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function SectionHeading({
  step,
  eyebrow,
  title,
  description,
}: {
  step: string;
  eyebrow: string;
  title: string;
  description: string;
}) {
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-[0.16em] text-primary">
        {step} · {eyebrow}
      </p>
      <h2 className="mt-1 text-base font-semibold">{title}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
    </div>
  );
}

function TargetSettingsPanel({
  account,
  settings,
  onChange,
  captionLimit,
  errors,
  kind,
}: {
  account: Account;
  settings: TargetSettings;
  onChange: (patch: Partial<TargetSettings>) => void;
  captionLimit: number | undefined;
  errors: string[];
  kind: ContentKind;
}) {
  const isYouTube = account.platform === "YOUTUBE";
  const id = account.id;
  return (
    <div
      className={cn(
        "flex flex-col gap-4 rounded-lg border bg-card p-4 shadow-sm",
        errors.length > 0 && "border-destructive/60",
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <PlatformMark platform={account.platform} className="size-9" />
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">
            {PLATFORM_LABELS[account.platform]}
            {account.platform === "INSTAGRAM" &&
              kind === "VIDEO" &&
              ` · ${MEDIA_TYPE_LABELS.REELS}`}
          </p>
          <p className="truncate text-sm font-medium">{account.accountName}</p>
        </div>
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={settings.overrideCaption}
          onChange={(e) => onChange({ overrideCaption: e.target.checked })}
        />
        {isYouTube ? "Use a different description" : "Use a different caption"}
      </label>
      {settings.overrideCaption && (
        <div className="flex flex-col gap-1">
          <Textarea
            value={settings.caption}
            onChange={(e) => onChange({ caption: e.target.value })}
            rows={3}
          />
          {captionLimit && (
            <p className="text-xs text-muted-foreground">
              {captionLength(settings.caption.trim())}/{captionLimit}
            </p>
          )}
        </div>
      )}

      {isYouTube && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-2 sm:col-span-2">
            <Label htmlFor={`${id}-title`}>Video title</Label>
            <Input
              id={`${id}-title`}
              value={settings.youtubeTitle}
              maxLength={YOUTUBE_TITLE_MAX}
              onChange={(e) => onChange({ youtubeTitle: e.target.value })}
              placeholder="What's this video about?"
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-format`}>Format</Label>
            <Select
              value={settings.youtubeMediaType}
              onValueChange={(value) => onChange({ youtubeMediaType: value as "VIDEO" | "SHORTS" })}
            >
              <SelectTrigger id={`${id}-format`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="VIDEO">Video</SelectItem>
                <SelectItem value="SHORTS">Short (vertical or square, ≤3 min)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-privacy`}>Visibility</Label>
            <Select
              value={settings.youtubePrivacy}
              onValueChange={(value) =>
                onChange({ youtubePrivacy: value as TargetSettings["youtubePrivacy"] })
              }
            >
              <SelectTrigger id={`${id}-privacy`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {YOUTUBE_PRIVACY_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-category`}>Category</Label>
            <Select
              value={settings.youtubeCategoryId}
              onValueChange={(value) =>
                onChange({ youtubeCategoryId: value as TargetSettings["youtubeCategoryId"] })
              }
            >
              <SelectTrigger id={`${id}-category`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {YOUTUBE_CATEGORIES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-kids`}>Made for kids?</Label>
            <Select
              value={settings.youtubeMadeForKids ? "yes" : "no"}
              onValueChange={(value) => onChange({ youtubeMadeForKids: value === "yes" })}
            >
              <SelectTrigger id={`${id}-kids`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="no">No, it's not made for kids</SelectItem>
                <SelectItem value="yes">Yes, it's made for kids</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2 sm:col-span-2">
            <Label htmlFor={`${id}-tags`}>Tags (optional, comma-separated)</Label>
            <Input
              id={`${id}-tags`}
              value={settings.youtubeTags}
              onChange={(e) => onChange({ youtubeTags: e.target.value })}
              placeholder="tutorial, product launch"
            />
          </div>
        </div>
      )}

      {errors.length > 0 && (
        <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3">
          {errors.map((error) => (
            <p key={error} className="text-xs text-destructive">
              {error}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
