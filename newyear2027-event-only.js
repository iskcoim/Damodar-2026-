// From 1,000 participants the only ticket is Event Only (without dinner). The server decides and says so through
// window.NY27_EVENT_ONLY (/api/newyear2027?state=js). Each element that must change carries its new wording:
//   data-eo="new content"   data-eo-hide   data-eo-href="new link"   data-eo-label="new aria-label"   data-eo-value="new value"
(function () {
  if (!window.NY27_EVENT_ONLY) return;
  var each = function (name, fn) { document.querySelectorAll('[' + name + ']').forEach(function (el) { fn(el, el.getAttribute(name)); }); };
  each('data-eo', function (el, v) { el.innerHTML = v; });
  each('data-eo-hide', function (el) { el.style.display = 'none'; });
  each('data-eo-href', function (el, v) { el.setAttribute('href', v); });
  each('data-eo-label', function (el, v) { el.setAttribute('aria-label', v); });
  each('data-eo-value', function (el, v) { el.value = v; });
})();
