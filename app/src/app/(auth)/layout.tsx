import type { ReactNode } from "react";
import { IconLock, Logo } from "@/components/icons";
import { Tilt } from "@/components/motion";

/** The vault door: centered shell for sign-in / sign-up on the contoured green shell. */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center px-4 pb-10 pt-[max(2.5rem,env(safe-area-inset-top))] bg-side overflow-hidden">
      <div className="contours contours-drift absolute inset-0 pointer-events-none" aria-hidden />
      <div className="relative w-full max-w-sm">
        <Tilt max={10}>
          <div className="flex items-center gap-3 justify-center mb-8 text-side-ink">
            <Logo size={38} />
            <div>
              <div className="font-display font-semibold tracking-[-0.01em] leading-none text-[21px]">PeaK</div>
              <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-side-ink-2 mt-1.5 leading-none">Portfolio intelligence</div>
            </div>
          </div>
        </Tilt>
        <div className="card p-6 sm:p-7 rise">{children}</div>
        <p className="mt-6 text-center font-mono text-[10.5px] tracking-[0.02em] text-side-ink-2 flex items-center justify-center gap-1.5">
          <IconLock /> Runs on this machine only. Credentials never leave it.
        </p>
      </div>
    </div>
  );
}
