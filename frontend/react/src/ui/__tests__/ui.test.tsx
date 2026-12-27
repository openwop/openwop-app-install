import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { StatusBadge } from '../StatusBadge.js';
import { Notice } from '../Notice.js';
import { Modal } from '../Modal.js';
import { ErrorBoundary } from '../ErrorBoundary.js';

afterEach(cleanup);

describe('StatusBadge', () => {
  it('renders the status text with the colored class', () => {
    render(<StatusBadge status="completed" />);
    const el = screen.getByText('completed');
    expect(el.className).toContain('status-badge');
    expect(el.className).toContain('completed');
  });

  it('maps an unknown status to the base (no tone) class', () => {
    render(<StatusBadge status="zonk" />);
    expect(screen.getByText('zonk').className.trim()).toBe('status-badge');
  });

  it('ADR 1267: a known tone carries a hidden icon beside its words, an unknown one none', () => {
    render(<><StatusBadge status="done" label="Done" /><StatusBadge status="zonk" /></>);
    const done = screen.getByText('Done');
    const icon = done.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(done.textContent).toBe('Done');
    expect(screen.getByText('zonk').querySelector('svg')).toBeNull();
  });
});

describe('Notice title and actions (ADR 1267)', () => {
  it('renders a bold title line, the body, then the actions, inside the banner', () => {
    render(<Notice variant="info" title="Setup is locked" actions={<button type="button">Open the budget</button>}>Rooms now change in the budget.</Notice>);
    const box = screen.getByRole('status');
    const title = screen.getByText('Setup is locked');
    expect(title.tagName).toBe('STRONG');
    const body = screen.getByText('Rooms now change in the budget.');
    const action = screen.getByRole('button', { name: 'Open the budget' });
    expect(box.contains(title) && box.contains(action)).toBe(true);
    expect(title.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('control: without them the message is one span after the icon, as before', () => {
    const { container } = render(<Notice variant="info">Plain</Notice>);
    expect(container.querySelector('.notice-body')).toBeNull();
    expect(screen.getByText('Plain').tagName).toBe('SPAN');
  });
});

describe('Modal', () => {
  it('renders children in a labelled dialog', () => {
    render(<Modal onClose={() => {}} label="Test dialog"><p>hello</p></Modal>);
    const dialog = screen.getByRole('dialog', { name: 'Test dialog' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByText('hello')).toBeTruthy();
  });

  it('calls onClose on Escape', () => {
    const onClose = vi.fn();
    render(<Modal onClose={onClose} label="d"><p>x</p></Modal>);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when the scrim is clicked but not the dialog body', () => {
    const onClose = vi.fn();
    render(<Modal onClose={onClose} label="d"><button>inside</button></Modal>);
    fireEvent.click(screen.getByText('inside'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog').parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders a busy loading state instead of children when loading', () => {
    render(<Modal onClose={() => {}} label="d" loading><p>body content</p></Modal>);
    const dialog = screen.getByRole('dialog', { name: 'd' });
    expect(dialog.getAttribute('aria-busy')).toBe('true');
    // The real body is suppressed while loading.
    expect(screen.queryByText('body content')).toBeNull();
    expect(screen.getByText('Loading…')).toBeTruthy();
  });

  it('is not busy and shows children when loading is unset (backward compatible)', () => {
    render(<Modal onClose={() => {}} label="d"><p>body content</p></Modal>);
    const dialog = screen.getByRole('dialog', { name: 'd' });
    expect(dialog.getAttribute('aria-busy')).toBeNull();
    expect(screen.getByText('body content')).toBeTruthy();
  });

  it('renders an inline error region above the body when error is set', () => {
    render(<Modal onClose={() => {}} label="d" error="Could not save"><p>body content</p></Modal>);
    const notice = screen.getByText('Could not save');
    expect(notice).toBeTruthy();
    // Error coexists with the body (not a replacement like loading).
    expect(screen.getByText('body content')).toBeTruthy();
    expect(notice.closest('.alert')?.className).toContain('error');
  });

  it('OVL-7: draws the M3 headline, supporting text and action row in order, and describes the dialog by the text', () => {
    render(
      <Modal onClose={() => {}} label="Delete board" headline="Delete this board?" supportingText="Its cards go too." actions={<button type="button">Delete</button>}>
        <p>body content</p>
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Delete board' });
    const heading = screen.getByRole('heading', { level: 2, name: 'Delete this board?' });
    const text = screen.getByText('Its cards go too.');
    const row = screen.getByRole('button', { name: 'Delete' }).parentElement;
    expect(row?.className).toBe('modal-actions');
    expect(dialog.getAttribute('aria-describedby')).toBe(text.id);
    const order = [heading, text, screen.getByText('body content'), row].map((el) => Array.from(dialog.querySelectorAll('*')).indexOf(el as Element));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // An explicit describedBy still wins over the supporting text.
    cleanup();
    render(<Modal onClose={() => {}} label="d" supportingText="x" describedBy="warn"><p>y</p></Modal>);
    expect(screen.getByRole('dialog').getAttribute('aria-describedby')).toBe('warn');
  });

  it('OVL-7: a dialog that passes no slot renders none of them and no description', () => {
    render(<Modal onClose={() => {}} label="d"><p>body content</p></Modal>);
    const dialog = screen.getByRole('dialog', { name: 'd' });
    expect(dialog.querySelector('.modal-headline, .modal-supporting, .modal-actions')).toBeNull();
    expect(dialog.getAttribute('aria-describedby')).toBeNull();
  });
});

describe('ErrorBoundary', () => {
  function Boom(): JSX.Element { throw new Error('kaboom'); }

  it('renders a recoverable fallback when a child throws', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ErrorBoundary label="test region"><Boom /></ErrorBoundary>);
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByRole('button', { name: /reload/i })).toBeTruthy();
    spy.mockRestore();
  });

  it('renders children when nothing throws', () => {
    render(<ErrorBoundary><p>safe</p></ErrorBoundary>);
    expect(screen.getByText('safe')).toBeTruthy();
  });

  it('calls a custom onRecover instead of reloading when provided (UI-2)', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onRecover = vi.fn();
    render(<ErrorBoundary label="r" onRecover={onRecover}><Boom /></ErrorBoundary>);
    fireEvent.click(screen.getByRole('button', { name: /reload/i }));
    expect(onRecover).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
