// ─── System Event Translators (v2) ───────────────────────────────────────────
// Pure stateless translators for permission, form/question, PTY, filesystem,
// installation update, and todo SSE events.

import type { PermissionId } from "../../shared-types.js";
import type {
	AskUserQuestion,
	OpenCodeEvent,
	RelayMessage,
	TodoItem,
	TodoStatus,
} from "../../types.js";
import {
	type FormField,
	isFileChangedEvent,
	isFormCreatedEvent,
	isInstallationUpdateEvent,
	isPermissionAskedEvent,
	isPtyCreatedEvent,
	isPtyDeletedEvent,
	isPtyEvent,
	isPtyExitedEvent,
	isTodoUpdatedEvent,
} from "../opencode-events.js";

/** Translate `permission.asked` event */
export function translatePermission(
	event: OpenCodeEvent,
	sessionId?: string,
): RelayMessage | null {
	if (!isPermissionAskedEvent(event)) return null;
	const props = event.properties;
	const sid = props.sessionID ?? sessionId;
	if (!sid) return null;

	return {
		type: "permission_request",
		sessionId: sid,
		requestId: props.id as PermissionId,
		toolName: props.action ?? "",
		toolInput: {
			patterns: props.resources ?? [],
			metadata: props.metadata ?? {},
		},
		always: props.save ?? [],
		toolUseId: props.id,
	};
}

/** Normalise a form's fields (object or array) into an array. */
function normalizeFormFields(
	fields: FormField[] | Record<string, FormField> | undefined,
): FormField[] {
	if (!fields) return [];
	if (Array.isArray(fields)) return fields;
	return Object.entries(fields).map(([key, value]) => ({ key, ...value }));
}

/** Translate a v2 form field → AskUserQuestion */
export function mapFormField(field: FormField): AskUserQuestion {
	const header = field.title ?? field.key ?? "";
	const options =
		field.type === "boolean"
			? [{ label: "Yes" }, { label: "No" }]
			: (field.options ?? []).map((o) => {
					const label = o.label ?? String(o.value ?? "");
					return o.description != null
						? { label, description: o.description }
						: { label };
				});
	return {
		question: header,
		header,
		options,
		multiSelect: field.type === "multiselect",
		custom: field.type === "boolean" ? false : (field.custom ?? true),
		...(field.key && { key: field.key }),
		...(field.type && { fieldType: field.type }),
	};
}

/** Translate `form.created` event → `ask_user` */
export function translateForm(
	event: OpenCodeEvent,
	sessionId?: string,
): RelayMessage | null {
	if (!isFormCreatedEvent(event)) return null;
	const form = event.properties.form;
	if (!form || typeof form.id !== "string") return null;

	const questions: AskUserQuestion[] = normalizeFormFields(form.fields).map(
		mapFormField,
	);
	const sid =
		(typeof event.properties["sessionID"] === "string" &&
			event.properties["sessionID"]) ||
		sessionId;

	return {
		type: "ask_user",
		toolId: form.id,
		questions,
		toolUseId: form.id,
		...(sid ? { sessionId: sid } : {}),
	};
}

/** Translate pty.* events */
export function translatePtyEvent(event: OpenCodeEvent): RelayMessage | null {
	if (!isPtyEvent(event)) return null;

	if (isPtyCreatedEvent(event)) {
		const info = event.properties.info;
		return {
			type: "pty_created",
			pty: {
				id: String(info?.id ?? ""),
				title: String(info?.title ?? ""),
				command: String(info?.command ?? ""),
				cwd: String(info?.cwd ?? ""),
				status: info?.status === "exited" ? "exited" : "running",
				pid: Number(info?.pid ?? 0),
			},
		};
	}

	if (isPtyExitedEvent(event)) {
		const props = event.properties;
		return {
			type: "pty_exited",
			ptyId: String(props.id ?? ""),
			exitCode: Number(props.exitCode ?? 0),
		};
	}

	if (isPtyDeletedEvent(event)) {
		const props = event.properties;
		return {
			type: "pty_deleted",
			ptyId: String(props.id ?? ""),
		};
	}

	return null;
}

/** Translate `filesystem.changed` → `file_changed` */
export function translateFileChanged(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isFileChangedEvent(event)) return null;
	const file = event.properties.file;
	if (typeof file !== "string" || file.length === 0) return null;
	return { type: "file_changed", path: file, changeType: "external" };
}

/** Translate `installation.update-available` → `update_available` */
export function translateInstallationUpdate(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isInstallationUpdateEvent(event)) return null;
	const version = event.properties.version;
	return {
		type: "update_available",
		...(version != null && { version }),
	};
}

/** Translate `todo.updated` → `todo_state` */
export function translateTodoUpdated(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isTodoUpdatedEvent(event)) return null;
	const items: TodoItem[] = (event.properties.todos ?? []).map((t, i) => ({
		id: `todo-${i}`,
		subject: t.content ?? "",
		status: (t.status as TodoStatus) ?? "pending",
	}));
	return { type: "todo_state", items };
}
