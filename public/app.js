// Progressive enhancement only: every feature works without this file.
(function () {
  'use strict';
  document.documentElement.classList.add('js');
  var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';

  // Prevent duplicate submits and confirm consequential actions.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var btn = e.submitter;
    if (btn && btn.dataset.confirm && !window.confirm(btn.dataset.confirm)) {
      e.preventDefault();
      return;
    }
    if (form.dataset.submitting === '1') {
      e.preventDefault();
      return;
    }
    form.dataset.submitting = '1';
    if (btn) {
      btn.dataset.busy = '1';
      btn.setAttribute('aria-busy', 'true');
    }
    setTimeout(function () {
      form.dataset.submitting = '';
      if (btn) {
        btn.dataset.busy = '';
        btn.removeAttribute('aria-busy');
      }
    }, 8000);
  });

  // Workspace switcher auto-submit.
  document.querySelectorAll('[data-autosubmit]').forEach(function (el) {
    el.addEventListener('change', function () {
      el.form.requestSubmit();
    });
  });

  // Mobile nav toggle.
  var toggle = document.querySelector('.rail-toggle');
  if (toggle)
    toggle.addEventListener('click', function () {
      var rail = toggle.closest('.rail');
      var open = rail.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

  // "/" focuses search.
  document.addEventListener('keydown', function (e) {
    var t = e.target;
    var typing =
      t &&
      (t.tagName === 'INPUT' ||
        t.tagName === 'TEXTAREA' ||
        t.tagName === 'SELECT' ||
        t.isContentEditable);
    if (e.key === '/' && !typing) {
      var q = document.getElementById('q');
      if (q) {
        e.preventDefault();
        q.focus();
      }
    }
    if (e.key === 'Escape') {
      var close = document.querySelector('[data-drawer-close]');
      if (close) window.location.href = close.getAttribute('href');
    }
  });

  // Focus management: drawers and error summaries.
  var drawer = document.querySelector('.drawer');
  if (drawer) {
    var hd = drawer.querySelector('h2');
    if (hd) {
      hd.setAttribute('tabindex', '-1');
      hd.focus();
    }
  }
  var summary = document.querySelector('[data-autofocus]');
  if (summary && !drawer) summary.focus();

  // Copy buttons.
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var el = document.getElementById(b.dataset.copy);
      if (el && navigator.clipboard)
        navigator.clipboard.writeText(el.textContent.trim()).then(function () {
          b.textContent = 'Copied';
        });
    });
  });

  // Knowledge upload: load a local text file into the textarea (still submitted as a normal form).
  document.querySelectorAll('[data-file-to]').forEach(function (input) {
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      if (!f) return;
      if (f.size > 200 * 1024) {
        alert('Files must be 200 KB or smaller.');
        input.value = '';
        return;
      }
      var r = new FileReader();
      r.onload = function () {
        document.getElementById(input.dataset.fileTo).value = r.result;
        var name = document.getElementById(input.dataset.nameTo);
        if (name) name.value = f.name;
      };
      r.readAsText(f);
    });
  });

  // Builder autosave: posts the current tab form as JSON-accepting request; server stays source of truth.
  var form = document.querySelector('form[data-autosave]');
  if (form) {
    var status = document.getElementById('save-status');
    var timer = null;
    var dirty = false;
    var setStatus = function (t) {
      if (status) status.textContent = t;
    };
    var save = function () {
      if (!dirty) return;
      dirty = false;
      var data = new URLSearchParams(new FormData(form));
      data.set('action', 'save');
      setStatus('Saving…');
      fetch(form.action, {
        method: 'POST',
        body: data,
        headers: { Accept: 'application/json', 'X-CSRF-Token': csrf },
        credentials: 'same-origin',
      })
        .then(function (r) {
          return r.json().then(function (j) {
            return { ok: r.ok, status: r.status, j: j };
          });
        })
        .then(function (res) {
          if (res.ok) {
            form.querySelector('input[name="revision"]').value = res.j.revision;
            setStatus('Draft saved · revision ' + res.j.revision + ' (not published)');
          } else if (res.status === 409) {
            setStatus('Not saved: this draft changed elsewhere. Reload before editing.');
          } else {
            setStatus(
              'Not saved: ' +
                ((res.j.error && res.j.error.message) || 'fix highlighted fields') +
                ' Use Save draft to see details.',
            );
          }
        })
        .catch(function () {
          setStatus('Not saved: network error. Your edits are still in the form.');
          dirty = true;
        });
    };
    form.addEventListener('input', function () {
      dirty = true;
      setStatus('Unsaved changes');
      clearTimeout(timer);
      timer = setTimeout(save, 1500);
    });
    window.addEventListener('beforeunload', function (e) {
      if (dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    form.addEventListener('submit', function () {
      dirty = false;
      clearTimeout(timer);
    });
  }
})();
