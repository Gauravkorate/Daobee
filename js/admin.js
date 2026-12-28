(() => {
  'use strict';

  const loginSection = document.getElementById('admin-login-section');
  const dashboardSection = document.getElementById('admin-dashboard');
  const loginForm = document.getElementById('admin-login-form');
  const loginPassword = document.getElementById('admin-password');
  const loginAlert = document.getElementById('admin-login-alert');
  const btnLogin = document.getElementById('btn-admin-login');
  const btnRefresh = document.getElementById('btn-admin-refresh');
  const btnLogout = document.getElementById('btn-admin-logout');
  const feedbackEl = document.getElementById('admin-feedback');

  const sectionTabs = document.querySelectorAll('.admin-section-tab');
  const panelDeposits = document.getElementById('admin-panel-deposits');
  const panelWithdrawals = document.getElementById('admin-panel-withdrawals');

  const statDepPendingCount = document.getElementById('stat-dep-pending-count');
  const statDepReviewCount = document.getElementById('stat-dep-review-count');
  const statDepPendingTotal = document.getElementById('stat-dep-pending-total');
  const depFilterBtns = document.querySelectorAll('.admin-dep-filter-btn');
  const depListEl = document.getElementById('admin-dep-list');

  const statPendingCount = document.getElementById('stat-pending-count');
  const statPendingNet = document.getElementById('stat-pending-net');
  const statFeesEarned = document.getElementById('stat-fees-earned');
  const filterBtns = document.querySelectorAll('.admin-filter-btn');
  const wdListEl = document.getElementById('admin-wd-list');

  let activeSection = 'deposits';
  let currentDepStatus = 'pending';
  let currentWdStatus = 'pending_24h';

  function getCookie(name) {
    const prefix = `${name}=`;
    const parts = document.cookie ? document.cookie.split(';') : [];
    for (let i = 0; i < parts.length; i += 1) {
      const item = parts[i].trim();
      if (item.startsWith(prefix)) {
        try {
          return decodeURIComponent(item.slice(prefix.length));
        } catch {
          return item.slice(prefix.length);
        }
      }
    }
    return '';
  }

  async function apiFetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && method !== 'HEAD') {
      headers['X-CSRF-Token'] = getCookie('daobee_csrf');
    }
    const res = await fetch(url, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  function showAlert(el, msg) {
    el.textContent = msg;
    el.hidden = false;
  }

  function showFeedback(msg, isSuccess) {
    feedbackEl.textContent = msg;
    feedbackEl.classList.toggle('is-success', isSuccess);
    feedbackEl.classList.toggle('is-error', !isSuccess);
    feedbackEl.hidden = false;
  }

  function formatDate(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  }

  function switchSection(section) {
    activeSection = section === 'withdrawals' ? 'withdrawals' : 'deposits';
    sectionTabs.forEach((tab) => tab.classList.toggle('is-active', tab.dataset.section === activeSection));
    panelDeposits.hidden = activeSection !== 'deposits';
    panelWithdrawals.hidden = activeSection !== 'withdrawals';
    feedbackEl.hidden = true;
    if (activeSection === 'deposits') loadDeposits();
    else loadWithdrawals();
  }

  function renderDeposits(rows) {
    depListEl.textContent = '';
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'admin-empty';
      empty.textContent = 'No deposit orders in this view.';
      depListEl.appendChild(empty);
      return;
    }

    rows.forEach((d) => {
      const card = document.createElement('article');
      card.className = 'admin-wd-card';

      const head = document.createElement('div');
      head.className = 'admin-wd-head';

      const who = document.createElement('div');
      const nameEl = document.createElement('strong');
      nameEl.textContent = d.userName;
      const emailEl = document.createElement('span');
      emailEl.className = 'admin-muted';
      emailEl.textContent = d.userEmail;
      who.append(nameEl, emailEl);

      const isReview = d.status === 'pending' && (d.submittedUtr || d.gatewayStatus === 'REVIEW');
      const badge = document.createElement('span');
      badge.className = `admin-status-badge status-${isReview ? 'review' : d.status}`;
      badge.textContent = isReview ? 'UTR SUBMITTED' : d.status.toUpperCase();
      head.append(who, badge);

      const moneyRow = document.createElement('div');
      moneyRow.className = 'admin-wd-money';

      const amtEl = document.createElement('strong');
      amtEl.className = 'admin-pay-amount text-gold';
      amtEl.textContent = `₹${d.amount}`;

      const metaEl = document.createElement('span');
      metaEl.className = 'admin-muted';
      const gwState = d.gatewayStatus ? ` · GW: ${d.gatewayStatus}` : '';
      metaEl.textContent = `${d.orderId}${gwState} · ${formatDate(d.createdAt)}`;
      moneyRow.append(amtEl, metaEl);

      card.append(head, moneyRow);

      if (d.submittedUtr) {
        const utrRow = document.createElement('div');
        utrRow.className = 'admin-upi-row';

        const utrCode = document.createElement('code');
        utrCode.className = 'admin-upi-code';
        utrCode.textContent = `UTR: ${d.submittedUtr}`;

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn-subtle btn-sm';
        copyBtn.textContent = 'Copy UTR';
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(d.submittedUtr);
            copyBtn.textContent = 'Copied!';
            window.setTimeout(() => { copyBtn.textContent = 'Copy UTR'; }, 1500);
          } catch {
            showFeedback(`UTR: ${d.submittedUtr}`, true);
          }
        });
        utrRow.append(utrCode, copyBtn);
        card.appendChild(utrRow);
      }

      if (d.status === 'pending') {
        const actions = document.createElement('div');
        actions.className = 'admin-wd-actions';

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'btn-primary btn-sm';
        approveBtn.textContent = `Approve & Credit ₹${d.amount}`;
        approveBtn.addEventListener('click', async () => {
          const utrNote = d.submittedUtr ? ` (UTR: ${d.submittedUtr})` : '';
          if (!window.confirm(`Confirm you received ₹${d.amount}${utrNote} from ${d.userName} in your bank/UPI app?`)) return;
          const res = await apiFetch('/api/admin/deposits/approve', { method: 'POST', body: { orderId: d.orderId } });
          if (!res.ok) {
            showFeedback(res.data?.error || 'Could not approve deposit.', false);
            return;
          }
          showFeedback(`Approved & credited ₹${d.amount} to ${d.userName}'s wallet!`, true);
          loadDeposits();
        });

        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'btn-subtle btn-sm admin-reject-btn';
        rejectBtn.textContent = 'Reject';
        rejectBtn.addEventListener('click', async () => {
          if (!window.confirm(`Reject deposit order ${d.orderId} (₹${d.amount})?`)) return;
          const res = await apiFetch('/api/admin/deposits/reject', { method: 'POST', body: { orderId: d.orderId } });
          if (!res.ok) {
            showFeedback(res.data?.error || 'Could not reject deposit.', false);
            return;
          }
          showFeedback(`Rejected deposit ${d.orderId}.`, true);
          loadDeposits();
        });

        actions.append(approveBtn, rejectBtn);
        card.appendChild(actions);
      }

      depListEl.appendChild(card);
    });
  }

  function renderWithdrawals(rows) {
    wdListEl.textContent = '';
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'admin-empty';
      empty.textContent = 'No withdrawal requests in this view.';
      wdListEl.appendChild(empty);
      return;
    }

    rows.forEach((w) => {
      const card = document.createElement('article');
      card.className = 'admin-wd-card';

      const head = document.createElement('div');
      head.className = 'admin-wd-head';

      const who = document.createElement('div');
      const nameEl = document.createElement('strong');
      nameEl.textContent = w.userName;
      const emailEl = document.createElement('span');
      emailEl.className = 'admin-muted';
      emailEl.textContent = w.userEmail;
      who.append(nameEl, emailEl);

      const badge = document.createElement('span');
      badge.className = `admin-status-badge status-${w.status}`;
      badge.textContent = w.status === 'pending_24h' ? 'PENDING' : w.status.toUpperCase();
      head.append(who, badge);

      const moneyRow = document.createElement('div');
      moneyRow.className = 'admin-wd-money';

      const payEl = document.createElement('strong');
      payEl.className = 'admin-pay-amount text-gold';
      payEl.textContent = `Pay ₹${w.netAmount}`;

      const breakEl = document.createElement('span');
      breakEl.className = 'admin-muted';
      breakEl.textContent = `Gross ₹${w.grossAmount} · 6% Fee ₹${w.feeAmount} · ${formatDate(w.createdAt)}`;
      moneyRow.append(payEl, breakEl);

      const upiRow = document.createElement('div');
      upiRow.className = 'admin-upi-row';

      const upiCode = document.createElement('code');
      upiCode.className = 'admin-upi-code';
      upiCode.textContent = w.upiId;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-subtle btn-sm';
      copyBtn.textContent = 'Copy UPI';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(w.upiId);
          copyBtn.textContent = 'Copied!';
          window.setTimeout(() => { copyBtn.textContent = 'Copy UPI'; }, 1500);
        } catch {
          showFeedback(`UPI ID: ${w.upiId}`, true);
        }
      });
      upiRow.append(upiCode, copyBtn);

      card.append(head, moneyRow, upiRow);

      if (w.status === 'pending_24h') {
        const actions = document.createElement('div');
        actions.className = 'admin-wd-actions';

        const paidBtn = document.createElement('button');
        paidBtn.type = 'button';
        paidBtn.className = 'btn-primary btn-sm';
        paidBtn.textContent = `Mark Paid (₹${w.netAmount})`;
        paidBtn.addEventListener('click', async () => {
          if (!window.confirm(`Confirm you already sent ₹${w.netAmount} to ${w.upiId}?`)) return;
          const res = await apiFetch('/api/admin/withdrawals/mark-paid', { method: 'POST', body: { id: w.id } });
          if (!res.ok) {
            showFeedback(res.data?.error || 'Could not update withdrawal.', false);
            return;
          }
          showFeedback(`Marked ₹${w.netAmount} to ${w.upiId} as PAID.`, true);
          loadWithdrawals();
        });

        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'btn-subtle btn-sm admin-reject-btn';
        rejectBtn.textContent = 'Reject & Refund';
        rejectBtn.addEventListener('click', async () => {
          if (!window.confirm(`Reject and refund ₹${w.grossAmount} back to ${w.userName}'s Daobee wallet?`)) return;
          const res = await apiFetch('/api/admin/withdrawals/reject', { method: 'POST', body: { id: w.id } });
          if (!res.ok) {
            showFeedback(res.data?.error || 'Could not reject withdrawal.', false);
            return;
          }
          showFeedback(`Rejected and refunded ₹${w.grossAmount} to ${w.userName}.`, true);
          loadWithdrawals();
        });

        actions.append(paidBtn, rejectBtn);
        card.appendChild(actions);
      }

      wdListEl.appendChild(card);
    });
  }

  async function loadDeposits() {
    const res = await apiFetch(`/api/admin/deposits?status=${encodeURIComponent(currentDepStatus)}`);
    if (res.status === 401) {
      loginSection.hidden = false;
      dashboardSection.hidden = true;
      return;
    }
    if (!res.ok) {
      showFeedback(res.data?.error || 'Failed to load deposits.', false);
      return;
    }
    const sum = res.data.summary || {};
    statDepPendingCount.textContent = String(sum.pendingCount || 0);
    statDepReviewCount.textContent = String(sum.reviewCount || 0);
    statDepPendingTotal.textContent = `₹${sum.pendingAmountTotal || 0}`;
    renderDeposits(res.data.deposits || []);
  }

  async function loadWithdrawals() {
    const res = await apiFetch(`/api/admin/withdrawals?status=${encodeURIComponent(currentWdStatus)}`);
    if (res.status === 401) {
      loginSection.hidden = false;
      dashboardSection.hidden = true;
      return;
    }
    if (!res.ok) {
      showFeedback(res.data?.error || 'Failed to load withdrawals.', false);
      return;
    }
    const sum = res.data.summary || {};
    statPendingCount.textContent = String(sum.pendingCount || 0);
    statPendingNet.textContent = `₹${sum.pendingNetTotal || 0}`;
    statFeesEarned.textContent = `₹${sum.totalFeesEarned || 0}`;
    renderWithdrawals(res.data.withdrawals || []);
  }

  async function boot() {
    const me = await apiFetch('/api/admin/me');
    if (me.ok && me.data?.authenticated) {
      loginSection.hidden = true;
      dashboardSection.hidden = false;
      switchSection('deposits');
    } else {
      loginSection.hidden = false;
      dashboardSection.hidden = true;
      if (me.ok && me.data && !me.data.configured) {
        showAlert(loginAlert, 'ADMIN_PASSWORD is not configured yet. Add ADMIN_PASSWORD (min 8 chars) in Render Environment.');
      }
    }
  }

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginAlert.hidden = true;
    btnLogin.disabled = true;
    try {
      const res = await apiFetch('/api/admin/login', {
        method: 'POST',
        body: { password: loginPassword.value },
      });
      if (!res.ok) {
        showAlert(loginAlert, res.data?.error || 'Invalid password.');
        return;
      }
      loginPassword.value = '';
      loginSection.hidden = true;
      dashboardSection.hidden = false;
      feedbackEl.hidden = true;
      switchSection('deposits');
    } finally {
      btnLogin.disabled = false;
    }
  });

  sectionTabs.forEach((tab) => {
    tab.addEventListener('click', () => switchSection(tab.dataset.section || 'deposits'));
  });

  btnRefresh.addEventListener('click', () => {
    feedbackEl.hidden = true;
    if (activeSection === 'deposits') loadDeposits();
    else loadWithdrawals();
  });

  btnLogout.addEventListener('click', async () => {
    await apiFetch('/api/admin/logout', { method: 'POST', body: {} });
    dashboardSection.hidden = true;
    loginSection.hidden = false;
  });

  depFilterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      depFilterBtns.forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      currentDepStatus = btn.dataset.status || 'pending';
      loadDeposits();
    });
  });

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      filterBtns.forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      currentWdStatus = btn.dataset.status || 'pending_24h';
      loadWithdrawals();
    });
  });

  boot();
})();
