/// Whole characters only, so an emoji is never split.
func clipped(_ text: String, maxText: Int) -> String {
  var length = 0
  var end = text.startIndex
  for index in text.indices {
    length += text[index].utf16.count
    if length > maxText { break }
    end = text.index(after: index)
  }
  return String(text[..<end])
}
