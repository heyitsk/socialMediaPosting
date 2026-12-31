import { ArrowLeft } from "lucide-react";
import { Link, useParams } from "react-router";
import { PlatformMark } from "@/components/platform-mark";
import { Badge } from "@/components/ui/badge";
import { formatDate, useAdminWorkspace } from "@/lib/admin";
import { formatWhen, type PostingLimit, pausedText, windowLabel } from "@/lib/posting-limits";
import { ROLE_LABELS } from "@/lib/session";
import { DataTable, ListState, Person } from "@/routes/admin/shared";

export function AdminWorkspacePage() {
  const { workspaceId = "" } = useParams();
  const { data: workspace, isPending, error } = useAdminWorkspace(workspaceId);

  return (
    <div className="flex flex-col gap-6">
      <Link
        to="/admin/workspaces"
        className="flex items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        All workspaces
      </Link>
      <ListState isPending={isPending} error={error} empty={null} />
      {workspace && (
        <>
          <div>
            <h2 className="flex items-center gap-2 text-xl font-semibold">
              {workspace.name}
              {workspace.isPersonal && <Badge variant="outline">Personal</Badge>}
            </h2>
            <p className="text-sm text-muted-foreground">
              Created {formatDate(workspace.createdAt)}
            </p>
          </div>

          <section className="flex flex-col gap-3">
            <h3 className="font-medium">Connected accounts</h3>
            {workspace.accounts.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing connected.</p>
            ) : (
              <DataTable
                label="Connected accounts"
                headers={["Account", "Posting limit", "Queued", "Can post next"]}
              >
                {workspace.accounts.map((account) => (
                  <tr key={account.id} className="align-top">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <PlatformMark platform={account.platform} className="size-8" />
                        <div>
                          <div className="font-medium">{account.accountName}</div>
                          <div className="text-xs text-muted-foreground">{account.platform}</div>
                        </div>
                      </div>
                    </td>
                    <LimitCells
                      limit={workspace.limits.find((l) => l.connectedAccountId === account.id)}
                    />
                  </tr>
                ))}
              </DataTable>
            )}
          </section>

          <section className="flex flex-col gap-3">
            <h3 className="font-medium">Members</h3>
            <DataTable label="Members" headers={["User", "Role", "Joined"]}>
              {workspace.members.map((member) => (
                <tr key={member.id}>
                  <td className="px-4 py-3">
                    <Person {...member} />
                  </td>
                  <td className="px-4 py-3">
                    <span className="mr-2">{ROLE_LABELS[member.role]}</span>
                    {member.revoked && <Badge variant="destructive">Revoked</Badge>}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{formatDate(member.joinedAt)}</td>
                </tr>
              ))}
            </DataTable>
          </section>
        </>
      )}
    </div>
  );
}

function LimitCells({ limit }: { limit: PostingLimit | undefined }) {
  if (!limit) {
    return (
      <td colSpan={3} className="px-4 py-3 text-muted-foreground">
        Posting isn't supported for this platform
      </td>
    );
  }
  const paused = pausedText(limit);
  const nextFree = limit.nextFreeAt;
  return (
    <>
      <td className="px-4 py-3">
        <span className="tabular-nums">
          {limit.used} / {limit.cap}
        </span>{" "}
        {limit.unit}{" "}
        <span className="text-xs text-muted-foreground">{windowLabel(limit.window)}</span>
        {paused && <p className="mt-1 max-w-72 text-xs text-destructive">{paused}</p>}
      </td>
      <td className="px-4 py-3 tabular-nums">{limit.upcoming}</td>
      <td className="px-4 py-3 whitespace-nowrap">
        {!nextFree
          ? "Not this week"
          : Date.parse(nextFree) <= Date.now()
            ? "Now"
            : formatWhen(nextFree)}
      </td>
    </>
  );
}
