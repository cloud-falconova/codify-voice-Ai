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

// Rehearsal voice: Web Speech API (browser-provided ASR/TTS). Labelled in the UI as not production.
(function () {
  'use strict';
  var box = document.querySelector('[data-voice]');
  if (!box) return;
  var Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  var synth = window.speechSynthesis;
  if (!Rec && !synth) return;
  box.hidden = false;
  var note = document.querySelector('[data-voice-note]');
  if (note) note.hidden = false;
  var mic = box.querySelector('[data-voice-mic]');
  var auto = box.querySelector('[data-voice-autoplay]');
  var langSel = box.querySelector('[data-voice-lang]');
  var status = box.querySelector('[data-voice-status]');
  var form = box.closest('form');
  var text = form && form.querySelector('textarea[name="text"]');
  var interrupted = form && form.querySelector('input[name="interrupted"]');
  var say = function (t) {
    if (status) status.textContent = t;
  };
  auto.checked = localStorage.getItem('cv-voice-autoplay') === '1';
  auto.addEventListener('change', function () {
    localStorage.setItem('cv-voice-autoplay', auto.checked ? '1' : '0');
  });

  var latest = document.querySelector('[data-latest-reply]');
  function speak(el) {
    if (!synth || !el) return;
    var u = new SpeechSynthesisUtterance(el.textContent.trim());
    var lang = el.getAttribute('data-locale') || langSel.value;
    u.lang = lang;
    var voices = synth.getVoices();
    var v =
      voices.find(function (x) {
        return x.lang === lang;
      }) ||
      voices.find(function (x) {
        return x.lang && x.lang.slice(0, 2) === lang.slice(0, 2);
      });
    if (v) u.voice = v;
    else if (lang === 'te-IN')
      say('No Telugu voice on this device; reading with the default voice.');
    u.onstart = function () {
      say('Playing reply…');
    };
    u.onend = function () {
      say('');
    };
    synth.cancel();
    synth.speak(u);
  }
  if (auto.checked && latest && synth) {
    if (synth.getVoices().length) speak(latest);
    else
      synth.onvoiceschanged = function () {
        synth.onvoiceschanged = null;
        speak(latest);
      };
  }

  if (!Rec) {
    mic.disabled = true;
    mic.setAttribute('aria-disabled', 'true');
    say('Speech recognition is not supported in this browser; type instead.');
    return;
  }
  var rec = null;
  var listening = false;
  mic.addEventListener('click', function () {
    if (listening && rec) {
      rec.stop();
      return;
    }
    if (synth && synth.speaking) {
      synth.cancel();
      if (interrupted) interrupted.checked = true;
    }
    rec = new Rec();
    rec.lang = langSel.value;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    var finalText = '';
    rec.onstart = function () {
      listening = true;
      mic.dataset.listening = '1';
      mic.setAttribute('aria-pressed', 'true');
      say('Listening… click again to stop.');
    };
    rec.onresult = function (e) {
      var interim = '';
      for (var i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
        else interim += e.results[i][0].transcript;
      }
      if (text) text.value = (finalText + interim).trim();
    };
    rec.onerror = function (e) {
      say(
        e.error === 'not-allowed'
          ? 'Microphone permission was denied.'
          : 'Speech recognition error: ' + e.error,
      );
    };
    rec.onend = function () {
      listening = false;
      mic.dataset.listening = '';
      mic.setAttribute('aria-pressed', 'false');
      if (text && finalText.trim()) {
        say('Sending…');
        form.requestSubmit(form.querySelector('button[type="submit"]:not([name])'));
      } else say('');
    };
    rec.start();
  });
})();
