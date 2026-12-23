import type { ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import "./scrollablePickerMenu.css";

export function ScrollablePickerMenu({ trigger, className, children }: {
  trigger: HTMLButtonElement | null;
  className: string;
  children: ReactNode;
}) {
  // Keep the menu inside a modal's focus trap, but outside its scrollable body.
  return <DropdownMenu.Portal container={trigger?.closest<HTMLElement>('[role="dialog"]')}>
    <DropdownMenu.Content className={`scrollable-picker-menu ${className}`} align="start" sideOffset={4} collisionPadding={8}>
      {children}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>;
}
