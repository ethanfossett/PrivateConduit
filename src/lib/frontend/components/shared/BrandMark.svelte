<script lang="ts">
	interface Props {
		/** Rendered icon size in px. Default 28. */
		size?: number;
		/** Subtle breathing opacity animation while connecting/loading. */
		animated?: boolean;
		/** Accessible label. Omit when decorative (aria-hidden). */
		label?: string;
		/** Additional CSS classes */
		class?: string;
	}

	let {
		size = 28,
		animated = false,
		label,
		class: className = "",
	}: Props = $props();

	const uid = $props.id();
	const bgId = `${uid}-bg`;
	const rimId = `${uid}-rim`;
	const chId = `${uid}-ch`;
</script>

<svg
	xmlns="http://www.w3.org/2000/svg"
	width={size}
	height={size}
	viewBox="0 0 32 32"
	class="shrink-0 {animated ? 'animate-pulse-dot' : ''} {className}"
	role={label ? "img" : undefined}
	aria-label={label}
	aria-hidden={label ? undefined : "true"}
>
	<defs>
		<linearGradient id={bgId} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
			<stop offset="0" stop-color="#0F172A" />
			<stop offset="1" stop-color="#1E293B" />
		</linearGradient>
		<linearGradient id={rimId} x1="16" y1="1" x2="16" y2="31" gradientUnits="userSpaceOnUse">
			<stop offset="0" stop-color="#FFFFFF" stop-opacity="0.28" />
			<stop offset="1" stop-color="#FFFFFF" stop-opacity="0.04" />
		</linearGradient>
		<linearGradient id={chId} x1="8" y1="8" x2="24" y2="24" gradientUnits="userSpaceOnUse">
			<stop offset="0" stop-color="#60A5FA" />
			<stop offset="1" stop-color="#38BDF8" />
		</linearGradient>
	</defs>
	<rect
		x="1"
		y="1"
		width="30"
		height="30"
		rx="7"
		fill="url(#{bgId})"
		stroke="url(#{rimId})"
		stroke-width="1"
	/>
	<path
		d="M8 2.25H24"
		stroke="#E0F2FE"
		stroke-opacity="0.32"
		stroke-width="0.9"
		stroke-linecap="round"
	/>
	<path
		d="M22.3 10.7A7.5 7.5 0 1 0 22.3 21.3"
		fill="none"
		stroke="url(#{chId})"
		stroke-width="2.9"
		stroke-linecap="round"
	/>
	<path
		d="M16 13.3A3.8 3.8 0 1 1 16 18.7"
		fill="none"
		stroke="url(#{chId})"
		stroke-opacity="0.92"
		stroke-width="2.5"
		stroke-linecap="round"
	/>
</svg>
