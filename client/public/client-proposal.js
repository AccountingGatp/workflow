const token = location.hash.slice(1);
const get = (id) => document.getElementById(id);
const status = get('status');
const confirmButton = get('confirm');
let proposal;
let choice;
let submitting = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function fee(plan) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: plan.currency, currencyDisplay: 'code', maximumFractionDigits: 2 }).format(plan.amount);
}

async function call(action, extra = {}) {
  const response = await fetch('/api/client-proposal/' + action, {
    method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...extra }),
  });
  const data = await response.json();
  if (!response.ok && !(response.status === 409 && data.selectedId)) throw new Error(data.error || 'Please try again.');
  return data;
}

function display() {
  const confirmed = proposal.plans.find((plan) => plan.id === proposal.selectedId);
  get('title').textContent = proposal.clientName;
  get('reference').textContent = 'Proposal ' + proposal.reference;
  get('reference').hidden = false;
  get('intro').textContent = confirmed ? 'Your choice is confirmed. GATP Solutions will be in touch with the next steps.' :
    'Review the options below, then confirm the plan you’d like.';
  const cards = get('plans');
  cards.replaceChildren();
  for (const plan of confirmed ? [confirmed] : proposal.plans) {
    const active = plan.id === (confirmed || choice)?.id;
    const card = element('article', '', active ? 'plan chosen' : 'plan');
    const price = element('p', fee(plan), 'price');
    if (plan.billing === 'monthly') price.append(element('span', '/ month'));
    const details = element('dl', '');
    const delivery = new Date(plan.deadline + 'T12:00:00Z').toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' });
    for (const [label, value] of [['Period', plan.period], [plan.billing === 'monthly' ? 'First delivery' : 'Target completion', delivery]]) {
      if (!value) continue;
      const row = element('div', '');
      row.append(element('dt', label), element('dd', value));
      details.append(row);
    }
    card.append(element('h2', plan.name), price, element('p', plan.scope, 'scope'), details);
    if (!confirmed) {
      const button = element('button', active ? 'Selected ' + plan.name : 'Select ' + plan.name);
      button.disabled = submitting;
      button.setAttribute('aria-pressed', String(active));
      button.addEventListener('click', () => { choice = plan; display(); confirmButton.focus(); });
      card.append(button);
    }
    cards.append(card);
  }
  get('confirmation').hidden = Boolean(confirmed) || !choice;
  if (choice) get('choice').textContent = choice.name + ' · ' + fee(choice) + (choice.billing === 'monthly' ? ' per month' : '');
  if (confirmed) {
    status.className = '';
    status.textContent = 'Confirmed plan · ' + confirmed.name;
  }
}

confirmButton.addEventListener('click', async () => {
  if (!choice || submitting) return;
  submitting = true;
  confirmButton.disabled = true;
  status.className = '';
  status.textContent = 'Saving your selection…';
  display();
  try {
    Object.assign(proposal, await call('select', { planId: choice.id }));
  } catch (error) {
    status.className = 'error';
    status.textContent = error.message;
  } finally {
    submitting = false;
    confirmButton.disabled = false;
    display();
  }
});

if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
  call('view').then((data) => { proposal = data; display(); }).catch((error) => { get('intro').textContent = error.message; });
} else {
  get('intro').textContent = 'This proposal link is incomplete. Open the full link from your email.';
}
