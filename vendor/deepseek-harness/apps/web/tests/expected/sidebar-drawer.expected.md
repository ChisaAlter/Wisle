390px: closed sidebar has no rail; main width 390px
open: main geometry retained; background inert; no resize handle
close: Session navigation, Plugins navigation, mask and Escape
retained: sidebar DOM and opener focus
768px: 56px rail; main width 712px; drawer focus transfers to the rail toggle
breakpoint motion: collapsed rail hides immediately and returns compact without crossfades; expanded sidebar and explicit toggles retain their slides
767px: hidden drawer; main width 767px; no page overflow
Global panels start below the 52px caption and fill the remaining height.
tooltips: sidebar and workspace controls escape the drawer and fit the viewport
search input: 16px on touch; 13px with a fine pointer
simulated keyboard: homepage and drawer retain 844px layout height without following the 360px visual viewport; Settings stays within the viewport
keyboard close: layout height stays 844px; sidebar search retained; Settings close remains reachable
shell coverage: drawer backing and mask cover 844px without synthetic safe-area insets
rotation: 844x390 then 390x844 restores shell height and sidebar breakpoint
A 951px folded landscape splits at 475.5px. Unfolding restores 248px and search focus. Portrait uses the 320px drawer.
fold transitions: sidebar controls follow the divider in both directions; reduced motion changes width without animation
drawer mask: opacity transitions from 0 to 1 on open and 1 to 0 on close
reduced motion: drawer and mask settle without transitions
The session title clears the phone opener by starting at 56px. Wider layouts use a 20px inset.
Plugins and scheduled tasks use 20px horizontal insets below 768px and 4vw above.
touch selected Session: More remains visible; update time is hidden; pinned rows offer Unpin before More with Workspace action spacing
touch Workspace: actions appear only while expanded, including after folding the focused row
fine pointer: folded Workspace actions remain available on hover
fine pointer: selected Session actions stay hidden until hover, including at 390px
