import { useState } from "react";
import { Link } from "react-router";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type AdminUser,
  formatDate,
  formatDateTime,
  PLATFORM_ROLE_LABELS,
  useAdminUsers,
  useRevokeUser,
  useSearchAndPage,
  useUnrevokeUser,
} from "@/lib/admin";
import { ROLE_LABELS, useMe } from "@/lib/session";
import {
  DataTable,
  ListState,
  Pager,
  Person,
  ReasonDialog,
  SearchBox,
} from "@/routes/admin/shared";

export function AdminUsersPage() {
  const { text, setText, q, page, setPage } = useSearchAndPage();
  const [status, setStatus] = useState<"all" | "revoked">("all");
  const { data, isPending, error } = useAdminUsers({ q, page, status });
  const [revoking, setRevoking] = useState<AdminUser | null>(null);
  const revoke = useRevokeUser();

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <SearchBox value={text} onChange={setText} label="Search name or email" />
        <Select
          value={status}
          onValueChange={(value) => {
            setStatus(value as "all" | "revoked");
            setPage(1);
          }}
        >
          <SelectTrigger aria-label="Show">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Everyone</SelectItem>
            <SelectItem value="revoked">Revoked only</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <ListState
        isPending={isPending}
        error={error}
        empty={data?.users.length === 0 ? "No users match." : null}
      />
      {data && data.users.length > 0 && (
        <DataTable
          label="Users"
          headers={["User", "Status", "Last sign-in", "Workspaces", "Action"]}
        >
          {data.users.map((user) => (
            <tr key={user.id} className="align-top">
              <td className="px-4 py-3">
                <Person name={user.name} email={user.email} avatarUrl={user.avatarUrl} />
              </td>
              <td className="px-4 py-3">
                <UserStatus user={user} />
              </td>
              <td className="px-4 py-3 whitespace-nowrap">
                {user.lastLoginAt ? formatDateTime(user.lastLoginAt) : "Never"}
              </td>
              <td className="px-4 py-3">
                <ul className="flex flex-col gap-1">
                  {user.workspaces.map((workspace) => (
                    <li key={workspace.id}>
                      <Link
                        to={`/admin/workspaces/${workspace.id}`}
                        className="underline-offset-4 hover:underline"
                      >
                        {workspace.name}
                      </Link>{" "}
                      <span className="text-xs text-muted-foreground">
                        {ROLE_LABELS[workspace.role]}
                      </span>
                    </li>
                  ))}
                </ul>
              </td>
              <td className="px-4 py-3">
                <UserActions user={user} onRevoke={() => setRevoking(user)} />
              </td>
            </tr>
          ))}
        </DataTable>
      )}
      <Pager page={page} total={data?.total ?? 0} onChange={setPage} />

      {revoking && (
        <ReasonDialog
          title={`Revoke ${revoking.name}?`}
          description={`${revoking.email} is signed out everywhere and can't sign in again until someone un-revokes them. Their unsent posts are cancelled in every workspace and don't come back. Workspaces and other members aren't affected.`}
          confirmLabel="Revoke access"
          isPending={revoke.isPending}
          onClose={() => setRevoking(null)}
          onConfirm={(reason) =>
            revoke.mutate({ user: revoking, reason }, { onSettled: () => setRevoking(null) })
          }
        />
      )}
    </div>
  );
}

function UserStatus({ user }: { user: AdminUser }) {
  const { revocation } = user;
  if (revocation) {
    return (
      <div className="flex max-w-64 flex-col gap-1">
        <Badge variant="destructive">Revoked</Badge>
        <p className="text-xs break-words">{revocation.reason}</p>
        <p className="text-xs text-muted-foreground">
          {PLATFORM_ROLE_LABELS[revocation.byRole]} {revocation.byEmail ?? ""},{" "}
          {formatDate(revocation.at)}
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-1">
      {user.signedIn ? (
        <Badge variant="secondary">Signed in</Badge>
      ) : (
        <Badge variant="outline">Signed out</Badge>
      )}
      {user.platformRole && <Badge>{PLATFORM_ROLE_LABELS[user.platformRole]}</Badge>}
    </div>
  );
}

function UserActions({ user, onRevoke }: { user: AdminUser; onRevoke: () => void }) {
  const { data: me } = useMe();
  const unrevoke = useUnrevokeUser();
  const isAdmin = me?.platformRole === "ADMIN";

  if (!user.revocation) {
    // Staff are removed on the Staff page; admins can't be revoked at all.
    if (user.platformRole) return <span className="text-xs text-muted-foreground">–</span>;
    return (
      <Button variant="destructive" size="sm" onClick={onRevoke}>
        Revoke
      </Button>
    );
  }
  if (user.revocation.byRole === "ADMIN" && !isAdmin) {
    return <span className="text-xs text-muted-foreground">Only an admin can undo this</span>;
  }
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={unrevoke.isPending}
        onClick={() => {
          if (window.confirm(`Let ${user.name} sign in again? Cancelled posts stay cancelled.`)) {
            unrevoke.mutate(user);
          }
        }}
      >
        Un-revoke
      </Button>
      {/* Repeats the cleanup, and as an admin takes over a staff revoke. */}
      <Button variant="ghost" size="sm" onClick={onRevoke}>
        {isAdmin && user.revocation.byRole === "STAFF" ? "Lock as admin" : "Revoke again"}
      </Button>
    </div>
  );
}
