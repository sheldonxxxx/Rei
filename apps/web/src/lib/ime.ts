interface KeyLike {
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
}

/**
 * True for a key press that belongs to an input method (Chinese, Japanese, Korean), such as the Enter that confirms a
 * word or the Escape that closes the candidate list: a text field must not act on it. Safari ends the composition before
 * it reports the confirming Enter, so that key is only told apart by key code 229.
 */
export function isImeKey(event: KeyLike): boolean {
  return (event.nativeEvent?.isComposing ?? event.isComposing) === true || event.keyCode === 229;
}
