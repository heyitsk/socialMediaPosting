import { formatDateTime, PLATFORM_ROLE_LABELS, useAuditLogs, useSearchAndPage } from "@/lib/admin";
import { DataTable, ListState, Pager, SearchBox } from "@/routes/admin/shared";

// AuditAction in backend db/audit.ts. An unknown one is shown as is.
const ACTION_LABELS: Record<string, string> = {
  "user.revoke": "Revoked user",
  "user.revoke_upgrade": "Locked a staff revoke as admin",
  "user.revoke_rerun": "Revoked again (already revoked)",
  "user.unrevoke": "Un-revoked user",
  "staff.invite": "Added staff",
  "staff.rehire": "Rehired staff",
  "staff.remove": "Removed staff",
  "admin.seed": "Made admin",
};

export function AdminAuditLogPage() {
  const { text, setText, q, page, setPage } = useSearchAndPage();
  const { data, isPending, error } = useAuditLogs({ q, page });

  return (
    <div className="flex flex-col gap-4">
      <SearchBox value={text} onChange={setText} label="Search by email" />
      <ListState
        isPending={isPending}
        error={error}
        empty={data?.entries.length === 0 ? "Nothing logged yet." : null}
      />
      {data && data.entries.length > 0 && (
        <DataTable label="Audit log" headers={["When", "Who", "Action", "To", "Reason"]}>
          {data.entries.map((entry) => (
            <tr key={entry.id} className="align-top">
              <td className="px-4 py-3 whitespace-nowrap">{formatDateTime(entry.createdAt)}</td>
              <td className="px-4 py-3">
                {entry.actorEmail}
                <div className="text-xs text-muted-foreground">
                  {PLATFORM_ROLE_LABELS[entry.actorRole]}
                </div>
              </td>
              <td className="px-4 py-3">{ACTION_LABELS[entry.action] ?? entry.action}</td>
              <td className="px-4 py-3">{entry.targetEmail}</td>
              <td className="max-w-72 px-4 py-3 break-words">{entry.reason ?? "–"}</td>
            </tr>
          ))}
        </DataTable>
      )}
      <Pager page={page} total={data?.total ?? 0} onChange={setPage} />
    </div>
  );
}
