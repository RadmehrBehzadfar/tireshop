import { Button } from "@/components/ui";
import { logoutAction } from "@/lib/auth/actions";

/**
 * Sign out. A real form post rather than a link, because signing out is a
 * state change: a GET that destroys a session can be fired by any image tag
 * on any page. The action deletes the session row, not just the cookie.
 */
export function SignOutButton() {
  return (
    <form action={logoutAction}>
      <Button type="submit" variant="ghost" size="sm">
        Sign out
      </Button>
    </form>
  );
}
