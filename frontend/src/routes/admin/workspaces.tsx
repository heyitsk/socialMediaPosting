import { Link } from "react-router";
import { PlatformMark } from "@/components/platform-mark";
import { Badge } from "@/components/ui/badge";
import { formatDate, useAdminWorkspaces, useSearchAndPage } from "@/lib/admin";
import { DataTable, ListState, Pager, Person, SearchBox } from "@/routes/admin/shared";

export function AdminWorkspacesPage() {
  const { text, setText, q, page, setPage } = useSearchAndPage();
  const { data, isPending, error } = useAdminWorkspaces({ q, page });

  return (
    <div className="flex flex-col gap-4">
      <SearchBox value={text} onChange={setText} label="Search workspace or owner" />
      <ListState
        isPending={isPending}
        error={error}
        empty={data?.workspaces.length === 0 ? "No workspaces match." : null}
      />
      {data && data.workspaces.length > 0 && (
        <DataTable
          label="Workspaces"
          headers={["Workspace", "Owner", "Members", "Connected platforms", "Created"]}
        >
          {data.workspaces.map((workspace) => (
            <tr key={workspace.id}>
              <td className="px-4 py-3">
                <Link
                  to={`/admin/workspaces/${workspace.id}`}
                  className="font-medium underline-offset-4 hover:underline"
                >
                  {workspace.name}
                </Link>{" "}
                {workspace.isPersonal && <Badge variant="outline">Personal</Badge>}
              </td>
              <td className="px-4 py-3">
                <Person {...workspace.owner} />
              </td>
              <td className="px-4 py-3 tabular-nums">{workspace.memberCount}</td>
              <td className="px-4 py-3">
                <Platforms platforms={workspace.platforms} />
              </td>
              <td className="px-4 py-3 whitespace-nowrap">{formatDate(workspace.createdAt)}</td>
            </tr>
          ))}
        </DataTable>
      )}
      <Pager page={page} total={data?.total ?? 0} onChange={setPage} />
    </div>
  );
}

function Platforms({ platforms }: { platforms: string[] }) {
  if (platforms.length === 0) return <span className="text-muted-foreground">None</span>;
  const counts = new Map<string, number>();
  for (const platform of platforms) counts.set(platform, (counts.get(platform) ?? 0) + 1);
  return (
    <ul className="flex flex-wrap gap-2">
      {[...counts].map(([platform, count]) => (
        <li key={platform} className="flex items-center gap-1" title={`${platform}: ${count}`}>
          <PlatformMark platform={platform} className="size-7" />
          <span className="sr-only">{platform}</span>
          {count > 1 && <span className="text-xs tabular-nums">×{count}</span>}
        </li>
      ))}
    </ul>
  );
}
