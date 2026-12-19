(function () {
  try {
    var saved = localStorage.getItem('ai_study_theme');
    if (saved === 'parchment' || saved === 'sepia') saved = 'paper';
    if (saved === 'dark' || saved === 'light' || saved === 'paper') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  } catch (_) {}
})();
