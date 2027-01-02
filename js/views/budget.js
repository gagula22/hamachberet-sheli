(function () {
  const CATEGORIES = ['אוכל','חשבונות','תחבורה','בילויים','קניות','בריאות','חיסכון','אחר'];

  let shown = null;   // 'YYYY-MM' שנבחר, או null = החודש הנוכחי
  const thisMonth = () => Store.todayKey().slice(0, 7);
  const show = m => { shown = m && m !== thisMonth() ? m : null; };
  const step = (m, n) => { const d = new Date(m + '-15T12:00'); d.setMonth(d.getMonth() + n); return Store.dateKey(d).slice(0, 7); };
  const monthName = m => new Date(m + '-15T12:00').toLocaleDateString('he-IL', { month: 'long', year: 'numeric' });
  const dated = t => /^\d{4}-\d{2}/.test(t.date || '');

  function render(root) {
    const month = shown || thisMonth();
    const redraw = () => { if (root.contains(txList)) { root.innerHTML = ''; render(root); } };   // לא אם עברו בינתיים למסך אחר
    const tx = Store.get('transactions') || [];
    const monthTx = tx.filter(t => (t.date || '').startsWith(month));
    const income = monthTx.filter(t => t.type === 'inc').reduce((s, t) => s + t.amount, 0);
    const expense = monthTx.filter(t => t.type === 'exp').reduce((s, t) => s + t.amount, 0);
    const net = income - expense;

    const form = buildForm();

    const txList = App.el('div', { class: 'stack' });
    function renderList() {
      txList.innerHTML = '';
      // החדשה למעלה: לפי התאריך, ובאותו יום האחרונה שנוספה קודם
      const all = (Store.get('transactions') || []).slice().reverse();
      const list = all.filter(t => dated(t) && t.date.startsWith(month)).sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
      const undated = all.filter(t => !dated(t));
      if (!list.length) txList.appendChild(App.el('div', { class: 'empty-state' }, all.length ? 'אין תנועות בחודש הזה' : 'עדיין אין תנועות'));
      list.forEach(addRow);
      // תנועה בלי תאריך לא שייכת לאף חודש, ולכן מוצגת תמיד. היא לא נכללת בסיכום.
      if (undated.length) txList.appendChild(App.el('h3', {}, 'בלי תאריך (לא נכללות בסיכום)'));
      undated.forEach(addRow);
    }
    function addRow(t) {
        const noteLabel = t.note || t.category;
        const noteEl = App.el('div', {
          class: 'editable-text',
          contenteditable: 'true',
          title: 'לחץ לעריכת ההערה',
          style: { fontWeight: 500 },
          onBlur: (e) => {
            const v = e.target.textContent.trim();
            const orig = t.note || '';
            if (v !== orig) {
              Store.set('transactions', (Store.get('transactions') || []).map(x => x.id === t.id ? { ...x, note: v } : x));
            }
          },
          onKeydown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
            if (e.key === 'Escape') { e.target.textContent = noteLabel; e.target.blur(); }
          }
        }, noteLabel);

        const amtEl = App.el('div', {
          class: 'tx-amt editable-text ' + (t.type === 'inc' ? 'inc' : 'exp'),
          contenteditable: 'true',
          title: 'לחץ לעריכת סכום',
          onBlur: (e) => {
            const raw = e.target.textContent.replace(/[^\d.]/g, '');
            const num = parseFloat(raw);
            if (num && num > 0 && num !== t.amount) {
              Store.set('transactions', (Store.get('transactions') || []).map(x => x.id === t.id ? { ...x, amount: num } : x));
            }
            redraw();
          },
          onKeydown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
            if (e.key === 'Escape') { e.target.textContent = (t.type === 'inc' ? '+' : '−') + '₪' + t.amount.toFixed(2); e.target.blur(); }
          }
        }, (t.type === 'inc' ? '+' : '−') + '₪' + t.amount.toFixed(2));

        txList.appendChild(App.el('div', { class: 'tx-item' }, [
          App.el('div', { class: 'tx-icon ' + (t.type === 'inc' ? 'inc' : 'exp') }, t.type === 'inc' ? '↑' : '↓'),
          App.el('div', {}, [
            noteEl,
            App.el('div', { style: { fontSize: '12px', color: 'var(--ink-soft)' } }, dated(t) ? `${t.category} · ${t.date}` : t.category)
          ]),
          amtEl,
          App.el('button', {
            class: 'btn-icon',
            onClick: () => {
              UndoDelete.remove('transactions', t.id, { one: 'התנועה נמחקה', many: 'תנועות נמחקו' });
              redraw();
            }
          }, '✕')
        ]));
    }
    renderList();

    const goTo = m => { show(m); redraw(); };
    const monthBar = App.el('div', { class: 'month-bar' }, [
      App.el('button', { class: 'btn btn-sm', onClick: () => goTo(step(month, -1)) }, '→ חודש קודם'),
      App.el('b', {}, monthName(month)),
      App.el('button', { class: 'btn btn-sm', onClick: () => goTo(step(month, 1)) }, 'חודש הבא ←')
    ]);

    const summary = App.el('div', { class: 'budget-summary' }, [
      App.el('div', { class: 'stat sage' }, [
        App.el('div', { class: 'stat-label' }, 'הכנסות'),
        App.el('div', { class: 'stat-value' }, '₪' + income.toFixed(2))
      ]),
      App.el('div', { class: 'stat blush' }, [
        App.el('div', { class: 'stat-label' }, 'הוצאות'),
        App.el('div', { class: 'stat-value' }, '₪' + expense.toFixed(2))
      ]),
      App.el('div', { class: 'stat ' + (net >= 0 ? 'sky' : 'butter') }, [
        App.el('div', { class: 'stat-label' }, 'יתרה'),
        App.el('div', { class: 'stat-value' }, (net >= 0 ? '+' : '−') + '₪' + Math.abs(net).toFixed(2))
      ])
    ]);

    root.append(
      App.el('div', { class: 'stack stack-lg' }, [
        monthBar,
        summary,
        App.el('div', { class: 'grid', style: { gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.2fr)', gap: '16px' } }, [
          App.el('div', { class: 'card' }, [
            App.el('h3', {}, 'הוספת תנועה'),
            form
          ]),
          App.el('div', { class: 'card' }, [
            App.el('h3', {}, month === thisMonth() ? `${monthTx.length} תנועות החודש` : `${monthTx.length} תנועות ב${monthName(month)}`),
            txList
          ])
        ])
      ])
    );

    function buildForm() {
      const type = App.el('select', { class: 'input' }, [
        App.el('option', { value: 'exp' }, 'הוצאה'),
        App.el('option', { value: 'inc' }, 'הכנסה')
      ]);
      const amount = App.el('input', { class: 'input', type: 'number', step: '0.01', placeholder: 'סכום' });
      const category = App.el('select', { class: 'input' }, CATEGORIES.map(c => App.el('option', { value: c }, c)));
      const note = App.el('input', { class: 'input', placeholder: 'הערה (רשות)' });
      const date = App.el('input', { class: 'input', type: 'date', value: Store.todayKey() });

      const btn = App.el('button', {
        class: 'btn',
        onClick: () => {
          const amt = parseFloat(amount.value);
          if (!amt || amt <= 0) { App.toast('הזן סכום תקין'); return; }
          const list = Store.get('transactions') || [];
          list.push({
            id: Store.uid(),
            type: type.value,
            amount: amt,
            category: category.value,
            note: note.value.trim(),
            date: date.value
          });
          Store.set('transactions', list);
          amount.value = ''; note.value = '';
          App.toast('נשמר');
          if (dated({ date: date.value })) show(date.value.slice(0, 7));   // החודש של התנועה, כדי שהיא תיראה ברשימה
          redraw();
        }
      }, 'הוסף');

      return App.el('div', { class: 'stack' }, [
        App.el('div', { class: 'grid', style: { gridTemplateColumns: '1fr 1fr', gap: '8px' } }, [type, amount]),
        category, note, date, btn
      ]);
    }
  }

  // פתיחת התקציב על החודש של תאריך מסוים. נקרא לפני המעבר למסך (חיפוש)
  window.BudgetView = { show(date) { show(dated({ date }) ? date.slice(0, 7) : null); } };
  App.register('budget', render);
})();
