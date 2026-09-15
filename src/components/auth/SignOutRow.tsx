import { logoutAction } from "@/lib/auth/actions";
import { cn } from "@/lib/cn";

/**
 * Sign out as a full-width row, for the phone menu.
 *
 * The account header's SignOutButton is a small ghost button — right beside a
 * name, wrong as a thumb target in a drawer of 56px rows. Same action, and the
 * same reason for being a form post: a state change must never be a GET.
 *
 * A server component, rendered by the shop layout and handed to the client
 * header as a prop, so the header never imports the auth actions itself.
 */
export function SignOutRow({ className }: { className?: string }) {
  return (
    <form action={logoutAction} className={className}>
      <button
        type="submit"
        className={cn(
          "flex min-h-[56px] w-full cursor-pointer items-center border-b border-edge py-s-2 pr-s-2 pl-s-4 text-left",
          "font-display text-subhead text-steel uppercase hover:bg-panel-2 hover:text-chrome motion-safe:transition-colors",
        )}
      >
        Sign out
      </button>
    </form>
  );
}

export default SignOutRow;
