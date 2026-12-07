/**
 * Keeps one failing panel from blanking the whole window. Without it, any
 * render error unmounts the entire React tree and leaves a white window.
 */
import { Component, type ReactNode } from "react";

export class ErrorBoundary extends Component<{ name: string; children: ReactNode }, { error?: Error }> {
	state: { error?: Error } = {};

	static getDerivedStateFromError(error: Error) {
		return { error };
	}

	componentDidCatch(error: Error) {
		console.error(`[${this.props.name}]`, error);
	}

	render() {
		const { error } = this.state;
		if (!error) return this.props.children;
		return (
			<div className="panel-error" role="alert">
				<strong>The {this.props.name} stopped working.</strong>
				<pre>{error.message}</pre>
				<div className="row">
					<button onClick={() => this.setState({ error: undefined })}>Try again</button>
					<button onClick={() => window.location.reload()}>Reload window</button>
				</div>
			</div>
		);
	}
}
