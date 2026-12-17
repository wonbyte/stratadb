// Example for .semguard/rules/files-parse.dl: this file does not parse
// (prettier leaves it alone: .prettierignore), so files-parse catches it;
// every other file of the fixture parses. Found in review: semguard
// reported no violation in a file it could not parse.

export function broken( {
  const = ;
}
