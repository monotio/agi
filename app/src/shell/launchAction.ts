/**
 * The top action's icon and accessible name: update while changes wait,
 * restart for the current room, play for another. The name includes the room
 * and selected Launch when the press starts one; the ▾ menu marks the choice.
 */
export interface LaunchActionInput {
  /** Changes wait to go into the game. */
  readonly pending: boolean;
  /** Presentation of the worker fallback when the active room was removed. */
  readonly beginning?: boolean;
  /** The selected Launch id: "carry", "my-game", "beginning" or the person's own. */
  readonly launch: string;
  readonly launchName: string;
  readonly room: string;
  /** The room is the one the game is in now. */
  readonly here: boolean;
}

export interface LaunchAction {
  readonly icon: "update" | "restart" | "play";
  /** The primary visible action text. */
  readonly text: string;
  /** The Launch name shown after the room; empty for Carry over and From my game. */
  readonly launch: string;
  /** The full action, for the accessible name and the tooltip. */
  readonly label: string;
}

export function launchAction(input: LaunchActionInput): LaunchAction {
  const update = (label: string): LaunchAction => ({
    icon: "update",
    text: "Update",
    launch: "",
    label,
  });
  if (input.launch === "beginning" || input.beginning)
    return input.pending
      ? update("Update and restart from the beginning")
      : {
          icon: "restart",
          text: "From the beginning",
          launch: "",
          label: "Restart from the beginning",
        };
  if (input.launch === "my-game")
    return input.pending
      ? update("Update and return to my game")
      : { icon: "play", text: "My game", launch: "", label: "Play from my game" };
  const launch = input.launch === "carry" ? "" : input.launchName;
  if (input.pending && input.here && !launch) return update("Update");
  const place = `${input.room}${launch ? ` with the launch ${launch}` : ""}`;
  const verb = input.here ? "Restart" : "Play";
  return input.pending
    ? update(`Update and ${verb.toLowerCase()} ${place}`)
    : {
        icon: input.here ? "restart" : "play",
        text: input.room,
        launch,
        label: `${verb} ${place}`,
      };
}

/** The selected Launch's name: a built-in one or the person's own. */
export function launchName(
  selected: string,
  choices: readonly { readonly id: string; readonly name: string }[],
): string {
  return selected === "my-game"
    ? "From my game"
    : selected === "beginning"
      ? "From the beginning"
      : (choices.find((entry) => entry.id === selected)?.name ?? "Carry over");
}
