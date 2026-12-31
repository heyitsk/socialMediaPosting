import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  formatDate,
  PLATFORM_ROLE_LABELS,
  type StaffMember,
  useInviteStaff,
  useRemoveStaff,
  useStaff,
} from "@/lib/admin";
import { DataTable, ListState, Person, ReasonDialog } from "@/routes/admin/shared";

export function AdminStaffPage() {
  const { data: staff, isPending, error } = useStaff();
  const [email, setEmail] = useState("");
  const [removing, setRemoving] = useState<StaffMember | null>(null);
  const invite = useInviteStaff();
  const remove = useRemoveStaff();

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    invite.mutate(email.trim().toLowerCase(), { onSuccess: () => setEmail("") });
  };

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={onSubmit} className="flex max-w-xl flex-col gap-2">
        <Label htmlFor="staff-email">Add staff</Label>
        <div className="flex gap-2">
          <Input
            id="staff-email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="name@example.com"
            required
          />
          <Button type="submit" disabled={!email.trim() || invite.isPending}>
            Add
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Staff see every workspace and can revoke users. No email is sent: ask them to sign in with
          Google using this address within 7 days.
        </p>
      </form>

      <ListState isPending={isPending} error={error} empty={null} />
      {staff && (
        <DataTable label="Staff" headers={["Person", "Role", "Status", "Action"]}>
          {staff.map((member) => (
            <tr key={member.id}>
              <td className="px-4 py-3">
                <Person
                  name={member.name ?? member.email}
                  email={member.email}
                  avatarUrl={member.avatarUrl}
                />
              </td>
              <td className="px-4 py-3">{PLATFORM_ROLE_LABELS[member.role]}</td>
              <td className="px-4 py-3">
                <StaffStatus member={member} />
              </td>
              <td className="px-4 py-3">
                <StaffAction
                  member={member}
                  onRemove={() => setRemoving(member)}
                  onInvite={() => invite.mutate(member.email)}
                  isInviting={invite.isPending}
                />
              </td>
            </tr>
          ))}
        </DataTable>
      )}

      {removing && (
        <ReasonDialog
          title={
            removing.acceptedAt
              ? `Remove ${removing.name ?? removing.email} from the staff?`
              : `Withdraw the invite for ${removing.email}?`
          }
          description={
            removing.acceptedAt
              ? "They lose the admin pages and their postUploaders account at once, and their unsent posts are cancelled. Only an admin can undo this."
              : "They won't get staff access when they sign in."
          }
          confirmLabel={removing.acceptedAt ? "Remove and revoke" : "Withdraw invite"}
          isPending={remove.isPending}
          onClose={() => setRemoving(null)}
          onConfirm={(reason) =>
            remove.mutate({ staff: removing, reason }, { onSettled: () => setRemoving(null) })
          }
        />
      )}
    </div>
  );
}

function StaffStatus({ member }: { member: StaffMember }) {
  switch (member.status) {
    case "ACTIVE":
      return <Badge variant="secondary">Active</Badge>;
    case "INVITED":
      return <Badge variant="outline">Invited, expires {formatDate(member.expiresAt)}</Badge>;
    case "EXPIRED":
      return <Badge variant="outline">Invite expired</Badge>;
    case "REMOVED":
      return (
        <Badge variant="destructive">
          Removed{member.removedAt && ` ${formatDate(member.removedAt)}`}
        </Badge>
      );
  }
}

function StaffAction({
  member,
  onRemove,
  onInvite,
  isInviting,
}: {
  member: StaffMember;
  onRemove: () => void;
  onInvite: () => void;
  isInviting: boolean;
}) {
  if (member.role === "ADMIN") return <span className="text-xs text-muted-foreground">–</span>;
  if (member.status === "REMOVED" || member.status === "EXPIRED") {
    return (
      <Button variant="outline" size="sm" disabled={isInviting} onClick={onInvite}>
        {member.acceptedAt ? "Rehire" : "Invite again"}
      </Button>
    );
  }
  return (
    <Button variant="destructive" size="sm" onClick={onRemove}>
      {member.status === "ACTIVE" ? "Remove" : "Withdraw"}
    </Button>
  );
}
