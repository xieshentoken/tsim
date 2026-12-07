import * as SelectPrimitive from "@radix-ui/react-select";
import { Children, isValidElement, useRef, useState, type ReactElement, type ReactNode } from "react";
import "./select.css";

type OptionProps = { value: string | number; disabled?: boolean; children: ReactNode };

// Option elements carry the same value, label and disabled state at every call site.
export function SelectOption({ children }: OptionProps) {
	return children;
}

export function Select({ value, onValueChange, disabled, required, title, "aria-label": label, "aria-describedby": description, children }: {
	value: string | number;
	onValueChange: (value: string) => void;
	disabled?: boolean;
	required?: boolean;
	title?: string;
	"aria-label": string;
	"aria-describedby"?: string;
	children: ReactNode;
}) {
	const trigger = useRef<HTMLButtonElement>(null);
	const [portal, setPortal] = useState<HTMLDialogElement | null>(null);
	const options = Children.toArray(children).filter((child): child is ReactElement<OptionProps> => isValidElement<OptionProps>(child) && child.type === SelectOption);
	const placeholder = options.find(option => option.props.value === "" && (required || option.props.disabled));
	const choices = options.filter(option => option !== placeholder);
	// Radix reserves "" to show the placeholder. Encode all real values so even a
	// selectable empty value (for example, Independent task) can be selected.
	const selected = choices.some(option => String(option.props.value) === String(value)) ? "v:" + value : "";

	return <SelectPrimitive.Root value={selected} onValueChange={next => onValueChange(next.slice(2))}
		disabled={disabled} required={required}
		onOpenChange={open => { if (open) setPortal(trigger.current?.closest("dialog") ?? null); }}>
		<SelectPrimitive.Trigger ref={trigger} className="app-select-trigger" title={title}
			aria-label={label} aria-describedby={description} data-value={value}>
			<span className="app-select-value">
				<SelectPrimitive.Value placeholder={placeholder?.props.children ?? "Select an option"} />
			</span>
			<SelectPrimitive.Icon aria-hidden>
				<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="m2.5 4.5 3.5 3.5 3.5-3.5" stroke="currentColor" strokeWidth="1.4" /></svg>
			</SelectPrimitive.Icon>
		</SelectPrimitive.Trigger>
		<SelectPrimitive.Portal container={portal ?? undefined}>
			<SelectPrimitive.Content className="app-select-popup" position="popper" sideOffset={4} collisionPadding={8}>
				<SelectPrimitive.ScrollUpButton className="app-select-scroll" aria-hidden>⌃</SelectPrimitive.ScrollUpButton>
				<SelectPrimitive.Viewport className="app-select-options">
					{choices.map(option => <SelectPrimitive.Item key={String(option.props.value)} value={"v:" + option.props.value}
						data-value={option.props.value} className="app-select-option" disabled={option.props.disabled}>
						<SelectPrimitive.ItemText>{option.props.children}</SelectPrimitive.ItemText>
						<SelectPrimitive.ItemIndicator aria-hidden>✓</SelectPrimitive.ItemIndicator>
					</SelectPrimitive.Item>)}
				</SelectPrimitive.Viewport>
				<SelectPrimitive.ScrollDownButton className="app-select-scroll" aria-hidden>⌄</SelectPrimitive.ScrollDownButton>
			</SelectPrimitive.Content>
		</SelectPrimitive.Portal>
	</SelectPrimitive.Root>;
}
