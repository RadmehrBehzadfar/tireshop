import { setFulfilmentAction } from "@/app/(shop)/actions";
import { cn } from "@/lib/cn";

import { FULFILMENT_CHOICES, type FulfilmentChoice } from "./fulfilment";

/**
 * What happens to the tires once they are paid for. It is a real decision
 * about the order, not a display toggle, so choosing it also adds or removes
 * the service lines that decision implies — fitting when we are fitting, a
 * storage season when we are also racking the set that comes off.
 */
export function FulfilmentPicker({ current }: { current: FulfilmentChoice }) {
  return (
    <fieldset className="flex flex-col gap-s-3 border border-edge bg-panel p-s-5 chamfer-14">
      <legend className="px-s-2 font-mono text-mono-label text-steel uppercase">
        What we do with them
      </legend>
      <div className="grid gap-s-2 md:grid-cols-3">
        {FULFILMENT_CHOICES.map((choice) => {
          const active = choice.value === current;
          return (
            <form key={choice.value} action={setFulfilmentAction} className="contents">
              <input type="hidden" name="fulfilment" value={choice.value} />
              <button
                type="submit"
                aria-pressed={active}
                className={cn(
                  "flex h-full flex-col gap-s-1 border p-s-4 text-left transition-colors chamfer-8",
                  active
                    ? "border-torch bg-panel-2"
                    : "border-edge bg-void hover:border-steel hover:bg-panel-2",
                )}
              >
                <span
                  className={cn(
                    "font-display text-[13px] font-extrabold tracking-[0.06em] uppercase",
                    active ? "text-torch" : "text-chrome",
                  )}
                >
                  {choice.label}
                </span>
                <span className="text-small text-steel">{choice.note}</span>
              </button>
            </form>
          );
        })}
      </div>
    </fieldset>
  );
}

export default FulfilmentPicker;
