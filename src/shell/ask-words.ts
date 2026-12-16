// AS13, UX6: what an ask's form says of a value Atom refused, in people's words; apart from
// words.ts so that Home, which has no form of an ask, does not load it (SH4).

/** AS13, UX6: people's-words sentence for one `422 ask.invalid` issue, aware of the field's constraints. */
export function askIssueSentence(
  code: string,
  prop?: { type?: string; format?: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number },
): string {
  switch (code) {
    case "required":
      return "This field is required.";
    case "minLength":
      return prop?.minLength !== undefined ? `Enter at least ${prop.minLength} ${prop.minLength === 1 ? "character" : "characters"}.` : "Enter a longer value.";
    case "maxLength":
      return prop?.maxLength !== undefined ? `Enter at most ${prop.maxLength} ${prop.maxLength === 1 ? "character" : "characters"}.` : "Enter a shorter value.";
    case "minimum":
      return prop?.minimum !== undefined ? `Enter at least ${prop.minimum}.` : "Enter a larger number.";
    case "maximum":
      return prop?.maximum !== undefined ? `Enter at most ${prop.maximum}.` : "Enter a smaller number.";
    case "format":
      if (prop?.format === "uri") return "Enter a full URL (for example, https://example.com).";
      if (prop?.format === "email") return "Enter a valid email address.";
      if (prop?.format === "date") return "Enter a valid date.";
      if (prop?.format === "date-time") return "Enter a valid date and time.";
      return "Check the format of this value.";
    case "enum":
      return "Choose one of the listed options.";
    case "type":
      if (prop?.type === "integer") return "Enter a whole number.";
      if (prop?.type === "number") return "Enter a valid number.";
      if (prop?.type === "boolean") return "Choose on or off.";
      return "Enter a valid value.";
    case "unknown":
    case "unexpected":
      return "This answer could not be accepted. Check the form and try again.";
    default:
      return "Check this value and try again.";
  }
}
