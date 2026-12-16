/** A request to open Agent can arrive while the worker is still committing Play. */
export function createPlayAgentOpening(open: () => void) {
  let pending: { requested: boolean } | null = null;

  return {
    async follow(transition: Promise<boolean>, stillCurrent: () => boolean): Promise<boolean> {
      const owner = { requested: false };
      pending = owner;
      let committed = false;
      try {
        committed = await transition;
      } finally {
        if (pending === owner) {
          pending = null;
          if (committed && owner.requested && stillCurrent()) open();
        }
      }
      return committed;
    },
    toggle() {
      if (pending) pending.requested = !pending.requested;
      else open();
    },
    requestOpen() {
      if (pending) pending.requested = true;
      else open();
    },
    cancel(): boolean {
      if (!pending?.requested) return false;
      pending.requested = false;
      return true;
    },
    retire() {
      pending = null;
    },
  };
}
