import React from 'react';
import { useLanguage } from '../i18n.js';
import { navigate } from './router.js';

type Props = { routeKey: string; children: React.ReactNode };
type State = { failed: boolean };

export class ScreenBoundary extends React.Component<Props, State> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  // Clear a failure on navigation without remounting healthy screens on ID changes.
  componentDidUpdate(previous: Props, previousState: State) {
    if (previousState.failed && previous.routeKey !== this.props.routeKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    return this.state.failed ? <ScreenRecovery /> : this.props.children;
  }
}

function ScreenRecovery() {
  const { language } = useLanguage();
  const ko = language === 'ko';
  return (
    <section className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 role="alert" className="text-lg font-semibold">
        {ko ? '화면을 불러오지 못했어요.' : 'This screen couldn’t load.'}
      </h1>
      <div className="flex flex-wrap justify-center gap-2">
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          {ko ? '새로고침' : 'Refresh'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => navigate({ name: 'rooms' }, true)}>
          {ko ? '홈으로' : 'Go home'}
        </button>
      </div>
    </section>
  );
}
