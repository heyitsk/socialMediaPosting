import { Navigate, NavLink, Outlet } from "react-router";
import { useAdminOverview } from "@/lib/admin";
import { useMe } from "@/lib/session";
import { cn } from "@/lib/utils";

const TABS = [
  { path: "/admin", label: "Users", adminOnly: false },
  { path: "/admin/workspaces", label: "Workspaces", adminOnly: false },
  { path: "/admin/staff", label: "Staff", adminOnly: true },
  { path: "/admin/audit-log", label: "Audit log", adminOnly: true },
];

export function AdminLayout() {
  const { data: me } = useMe();
  if (!me?.platformRole) return <Navigate to="/" replace />;
  const isAdmin = me.platformRole === "ADMIN";

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-3xl font-semibold tracking-tight">Admin</h1>
      <Overview />
      <nav className="flex gap-1 overflow-x-auto border-b" aria-label="Admin pages">
        {TABS.filter((tab) => isAdmin || !tab.adminOnly).map((tab) => (
          <NavLink
            key={tab.path}
            to={tab.path}
            end={tab.path === "/admin"}
            className={({ isActive }) =>
              cn(
                "-mb-px whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/40",
                isActive && "border-primary text-foreground",
              )
            }
          >
            {tab.label}
          </NavLink>
        ))}
      </nav>
      <Outlet />
    </div>
  );
}

// For /admin/staff and /admin/audit-log.
export function RequireAdmin() {
  const { data: me } = useMe();
  return me?.platformRole === "ADMIN" ? <Outlet /> : <Navigate to="/admin" replace />;
}

function Overview() {
  const { data, error } = useAdminOverview();
  if (error) return <p className="text-sm text-destructive">{error.message}</p>;
  const totals = [
    { label: "Users", value: data?.users },
    { label: "Signed in now", value: data?.signedInUsers },
    { label: "Revoked", value: data?.revokedUsers },
    { label: "Workspaces", value: data?.workspaces },
    { label: "Connected accounts", value: data?.connectedAccounts },
  ];
  return (
    <dl className="flex flex-wrap gap-x-10 gap-y-4">
      {totals.map((total) => (
        <div key={total.label} className="flex flex-col-reverse">
          <dt className="text-xs text-muted-foreground">{total.label}</dt>
          <dd className="text-2xl font-semibold tabular-nums">{total.value ?? "–"}</dd>
        </div>
      ))}
    </dl>
  );
}
