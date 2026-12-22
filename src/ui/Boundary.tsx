// Keeps an error in one part of the window to that part: without this, React takes the whole page down with it, and the
// app is an empty window until it is opened again.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { logError } from './errors';

interface Props {
  /** What the part is called on the screen. None: the whole window. */
  name?: string;
  /** What it shows. When that changes, it is drawn again: the cause may be gone. */
  of?: unknown;
  /** For windows on top of the page: closes them. */
  onClose?: () => void;
  /** Shown in its place, for a part too small for the notice. */
  instead?: ReactNode;
  children: ReactNode;
}

interface State {
  error?: Error;
  where?: string;
  copied?: boolean;
}

export class Boundary extends Component<Props, State> {
  state: State = {};

  static getDerivedStateFromError(e: unknown): State {
    return { error: e instanceof Error ? e : new Error(String(e)) };
  }

  componentDidCatch(e: unknown, info: ErrorInfo): void {
    this.setState({ where: info.componentStack ?? undefined });
    logError(this.props.name ?? '전체', e, info.componentStack?.trim().split('\n').slice(0, 8).join('\n'));
  }

  componentDidUpdate(before: Props): void {
    if (this.state.error && before.of !== this.props.of) this.setState({ error: undefined, where: undefined, copied: undefined });
  }

  private again = (): void => {
    this.props.onClose?.();
    this.setState({ error: undefined, where: undefined, copied: undefined });
  };

  private copy = async (): Promise<void> => {
    const { error, where } = this.state;
    const lines = (s: string | undefined, n: number) => (s ?? '').split('\n').filter((l) => l.trim()).slice(0, n).join('\n');
    try {
      await navigator.clipboard.writeText(`Ai-De 화면 오류 (${this.props.name ?? '전체'})\n${lines(error?.stack ?? String(error), 8)}\n\n${lines(where, 8)}`);
      this.setState({ copied: true });
    } catch {
      /* the text stays on the screen */
    }
  };

  render(): ReactNode {
    const { error, copied } = this.state;
    const { name, onClose, instead, children } = this.props;
    if (!error) return children;
    if (instead !== undefined) return instead;
    const notice = (
      <div className="broken" role="alert">
        <b>{name ? `「${name}」 화면에 문제가 생겼어요` : '화면에 문제가 생겼어요'}</b>
        <p>{name ? '다른 곳은 그대로 쓸 수 있고, 하던 작업도 계속 돌아요.' : '에이전트와 작업은 계속 돌고 있어요. 다시 열면 보통 풀려요.'}</p>
        <pre>{error.message || String(error)}</pre>
        <div className="row">
          {name ? (
            <button className="btn small primary" onClick={this.again}>
              {onClose ? '닫기' : '다시 그리기'}
            </button>
          ) : (
            <button className="btn small primary" onClick={() => location.reload()}>
              다시 열기
            </button>
          )}
          <button className="btn small" onClick={() => void this.copy()}>
            {copied ? '복사했어요' : '오류 내용 복사'}
          </button>
        </div>
      </div>
    );
    return onClose ? <div className="modal-back">{notice}</div> : notice;
  }
}
