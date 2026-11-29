import { useEffect, type RefObject } from "react";
import { useEscapeKey } from "./useEscapeKey";
import { useFocusTrap } from "./useFocusTrap";

export function useClientDialog(
  dialogRef: RefObject<HTMLDivElement | null>,
  closeRef: RefObject<HTMLButtonElement | null>,
  onClose: () => void,
) {
  useFocusTrap(dialogRef);
  useEscapeKey(onClose);
  useEffect(() => {
    const trigger = document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (trigger instanceof HTMLElement && trigger !== document.body && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
      if (document.activeElement === document.body) {
        document.getElementById("main")?.focus({ preventScroll: true });
      }
    };
  }, [closeRef]);
}
