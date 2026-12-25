(() => {
  'use strict';

  const supportsUserInvalid = (() => {
    try {
      return CSS.supports('selector(:user-invalid)');
    } catch {
      return false;
    }
  })();

  const dirtyState = new WeakMap();
  const forced = new WeakSet(); // fields flagged by a submit attempt (novalidate forms)
  const flagged = new WeakSet();
  const announced = new WeakSet();

  let announcer = null;
  let announceTimer = null;
  let announcedField = null;

  function ensureAnnouncer() {
    if (announcer) return announcer;
    announcer = document.createElement('div');
    announcer.setAttribute('aria-live', 'polite');
    announcer.classList.add('visually-hidden');
    document.body.append(announcer);
    return announcer;
  }

  // Link the error message (the id in data-error) in aria-describedby only while shown
  function linkError(el, shown) {
    const errorId = el.dataset?.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) {
      el.setAttribute('aria-describedby', ids.join(' '));
    } else {
      el.removeAttribute('aria-describedby');
    }
  }

  function spokenText(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
      n.replaceWith(`${n.getAttribute('aria-label')}: `);
    });
    return copy.textContent.replace(/\s+/g, ' ').trim();
  }

  function announceError(el) {
    const errorId = el.dataset?.error;
    if (!errorId) return;
    const errorEl = document.getElementById(errorId);
    if (!errorEl) return;

    const live = ensureAnnouncer();
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
    clearTimeout(announceTimer);
    live.textContent = '';
    announcedField = el;

    // Delay briefly so screen reader finishes announcing newly focused control first
    announceTimer = window.setTimeout(() => {
      live.textContent = label + spokenText(errorEl);
    }, 500);
  }

  function isFieldUserInvalid(el) {
    if (supportsUserInvalid) {
      return el.matches(':user-invalid');
    }
    const state = dirtyState.get(el);
    return Boolean(state?.hasInteracted && state?.hasBlurred && !el.validity.valid);
  }

  function syncFieldState(el, announce = false) {
    if (!el || !el.matches?.('input, select, textarea')) return;

    const fieldWrapper = el.closest('.field');
    const isForced = forced.has(el);
    const invalid = isForced ? !el.validity.valid : isFieldUserInvalid(el);

    if (isForced) {
      el.classList.toggle('user-invalid-fallback', invalid);
      el.classList.toggle('user-valid-fallback', !invalid);
    } else if (!supportsUserInvalid) {
      const state = dirtyState.get(el);
      const showFallback = Boolean(state?.hasInteracted && state?.hasBlurred);
      el.classList.toggle('user-invalid-fallback', showFallback && !el.validity.valid);
      el.classList.toggle('user-valid-fallback', showFallback && el.validity.valid);
    }

    if (fieldWrapper) {
      fieldWrapper.classList.toggle('field-invalid', invalid);
    }

    if (invalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el && announcer) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  }

  function markAllControlsForSubmit(form) {
    const controls = form.querySelectorAll('input, select, textarea');
    controls.forEach((control) => {
      dirtyState.set(control, { hasInteracted: true, hasBlurred: true });
      forced.add(control);
      announced.add(control);
      syncFieldState(control, false);
    });
  }

  function clearFormState(form) {
    const controls = form.querySelectorAll('input, select, textarea');
    controls.forEach((control) => {
      dirtyState.delete(control);
      forced.delete(control);
      flagged.delete(control);
      announced.delete(control);
      control.classList.remove('user-invalid-fallback', 'user-valid-fallback');
      control.closest('.field')?.classList.remove('field-invalid');
      control.setAttribute('aria-invalid', 'false');
      linkError(control, false);
    });
  }

  function validateForm(form) {
    const isValid = form.checkValidity();
    if (!isValid) {
      markAllControlsForSubmit(form);
      const firstInvalid = form.querySelector(':invalid');
      firstInvalid?.focus();
      return false;
    }
    return true;
  }

  function init(root = document) {
    ensureAnnouncer();

    root.querySelectorAll('input, select, textarea').forEach((el) => {
      syncFieldState(el, false);
    });

    root.addEventListener('blur', (e) => {
      const target = e.target;
      if (!target.matches?.('input, select, textarea')) return;
      if (!supportsUserInvalid) {
        const state = dirtyState.get(target) || { hasInteracted: false, hasBlurred: false };
        state.hasBlurred = true;
        dirtyState.set(target, state);
      }
      syncFieldState(target, true);
    }, true);

    root.addEventListener('input', (e) => {
      const target = e.target;
      if (!target.matches?.('input, select, textarea')) return;
      if (!supportsUserInvalid) {
        const state = dirtyState.get(target) || { hasInteracted: false, hasBlurred: false };
        state.hasInteracted = true;
        dirtyState.set(target, state);
      }
      if (target.hasAttribute('aria-invalid')) {
        syncFieldState(target, false);
      }
    });

    root.addEventListener('change', (e) => {
      const target = e.target;
      if (!target.matches?.('input, select, textarea')) return;
      if (!supportsUserInvalid) {
        dirtyState.set(target, { hasInteracted: true, hasBlurred: true });
      }
      syncFieldState(target, true);
    }, true);

    root.addEventListener('invalid', (e) => {
      const target = e.target;
      if (!target.matches?.('input, select, textarea')) return;
      if (!supportsUserInvalid) {
        dirtyState.set(target, { hasInteracted: true, hasBlurred: true });
      }
      announced.add(target);
      syncFieldState(target, false);
    }, true);

    root.addEventListener('reset', (e) => {
      const form = e.target;
      if (!form?.matches?.('form')) return;
      window.setTimeout(() => clearFormState(form), 0);
    }, true);
  }

  window.DaobeeValidation = {
    init,
    validateForm,
    clearFormState,
  };
})();
