const NEAR_BOTTOM_PX = 32

// Whether a scrolling log should keep following new output, after a scroll event.
// Any upward move lets go, however small, so a slow scroll isn't yanked back by
// the next token; coming back down to the bottom picks it up again.
export function followsOutput(
  following: boolean,
  lastScrollTop: number,
  el: { scrollTop: number; scrollHeight: number; clientHeight: number }
): boolean {
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight
  // The browser also moves up on its own when content shrinks, but lands at the end.
  if (distance <= 1) return true
  if (el.scrollTop < lastScrollTop) return false
  return distance < NEAR_BOTTOM_PX ? true : following
}
