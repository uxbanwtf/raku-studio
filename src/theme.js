// Puts the chosen theme on the page before anything is drawn, so it never flashes.
// The colors of each theme are at the top of styles.css.
document.documentElement.dataset.theme = localStorage.getItem('raku.theme') || 'slate';
