import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api, apiErrorMessage } from "@/lib/api";
import type { components } from "@/lib/api-schema";

// Data for the platform's own admin pages (/admin). Roles here only decide
// what's shown: the backend enforces every rule.

export type AdminUser = components["schemas"]["AdminUser"];
export type StaffMember = components["schemas"]["StaffMember"];
type Cleanup = components["schemas"]["AdminCleanupResult"];

export const ADMIN_PAGE_SIZE = 50;
export const PLATFORM_ROLE_LABELS = { ADMIN: "Admin", STAFF: "Staff" } as const;

function unwrap<T>(result: { data?: T; error?: unknown }, fallback: string): T {
  if (result.data === undefined) throw new Error(apiErrorMessage(result.error, fallback));
  return result.data;
}

export function useAdminOverview() {
  return useQuery({
    queryKey: ["admin", "overview"],
    queryFn: async () => unwrap(await api.GET("/api/admin/overview"), "Couldn't load totals."),
  });
}

export function useAdminUsers(query: { q: string; page: number; status: "all" | "revoked" }) {
  return useQuery({
    queryKey: ["admin", "users", query],
    queryFn: async () =>
      unwrap(await api.GET("/api/admin/users", { params: { query } }), "Couldn't load users."),
    placeholderData: keepPreviousData,
  });
}

export function useAdminWorkspaces(query: { q: string; page: number }) {
  return useQuery({
    queryKey: ["admin", "workspaces", query],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/admin/workspaces", { params: { query } }),
        "Couldn't load workspaces.",
      ),
    placeholderData: keepPreviousData,
  });
}

export function useAdminWorkspace(workspaceId: string) {
  return useQuery({
    queryKey: ["admin", "workspace", workspaceId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/admin/workspaces/{workspaceId}", { params: { path: { workspaceId } } }),
        "Couldn't load this workspace.",
      ),
  });
}

export function useStaff() {
  return useQuery({
    queryKey: ["admin", "staff"],
    queryFn: async () => unwrap(await api.GET("/api/admin/staff"), "Couldn't load staff."),
  });
}

export function useAuditLogs(query: { q: string; page: number }) {
  return useQuery({
    queryKey: ["admin", "audit-logs", query],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/admin/audit-logs", { params: { query } }),
        "Couldn't load the audit log.",
      ),
    placeholderData: keepPreviousData,
  });
}

// Any admin action can change every list (users, staff, totals, audit log).
// On errors too: a refusal usually means the page was out of date.
function useAdminMutation<Input, Output>(
  run: (input: Input) => Promise<Output>,
  onDone: (output: Output, input: Input) => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: onDone,
    onError: (error) => toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
  });
}

function reportCleanup(who: string, { cancelledPosts, complete }: Cleanup) {
  if (!complete) {
    toast.warning(`${who} is locked out, but some cleanup failed. Revoke again to finish it.`);
    return;
  }
  const posts =
    cancelledPosts === 0
      ? ""
      : ` ${cancelledPosts} unsent ${cancelledPosts === 1 ? "post" : "posts"} cancelled.`;
  toast.success(`${who} is locked out.${posts}`);
}

export function useRevokeUser() {
  return useAdminMutation(
    async ({ user, reason }: { user: AdminUser; reason: string }) =>
      unwrap(
        await api.POST("/api/admin/users/{userId}/revoke", {
          params: { path: { userId: user.id } },
          body: { reason },
        }),
        "Couldn't revoke this user.",
      ),
    (cleanup, { user }) => reportCleanup(user.name, cleanup),
  );
}

export function useUnrevokeUser() {
  return useAdminMutation(
    async (user: AdminUser) => {
      const { error, response } = await api.POST("/api/admin/users/{userId}/unrevoke", {
        params: { path: { userId: user.id } },
      });
      if (!response.ok) throw new Error(apiErrorMessage(error, "Couldn't un-revoke this user."));
    },
    (_, user) => toast.success(`${user.name} can sign in again.`),
  );
}

export function useInviteStaff() {
  return useAdminMutation(
    async (email: string) =>
      unwrap(await api.POST("/api/admin/staff", { body: { email } }), "Couldn't add them."),
    ({ status }, email) =>
      toast.success(
        status === "added"
          ? `${email} is on the staff now.`
          : `${email} joins the staff when they sign in with Google.`,
      ),
  );
}

export function useRemoveStaff() {
  return useAdminMutation(
    async ({ staff, reason }: { staff: StaffMember; reason: string }) =>
      unwrap(
        await api.POST("/api/admin/staff/{staffId}/remove", {
          params: { path: { staffId: staff.id } },
          body: { reason },
        }),
        "Couldn't remove them.",
      ),
    (cleanup, { staff }) => {
      if (staff.acceptedAt) reportCleanup(staff.name ?? staff.email, cleanup);
      else toast.success(`Invite for ${staff.email} withdrawn.`);
    },
  );
}

// Search box state plus the page it applies to: typing waits a moment before
// searching, and a new search starts from page 1.
export function useSearchAndPage() {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(text.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [text]);
  return { text, setText, q, page, setPage };
}

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
export const formatDate = (value: string) => DATE.format(new Date(value));
export const formatDateTime = (value: string) => DATE_TIME.format(new Date(value));
