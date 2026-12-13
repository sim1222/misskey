import Cropper from 'cropperjs';

// Keep the image fixed. In Cropper 2.0.0-beta the selection handled wheel zoom.
const template = `
<cropper-canvas background>
	<cropper-image></cropper-image>
	<cropper-shade hidden></cropper-shade>
	<cropper-handle action="select" plain></cropper-handle>
	<cropper-selection initial-coverage="0.5" movable resizable zoomable>
		<cropper-grid role="grid" bordered covered></cropper-grid>
		<cropper-crosshair centered></cropper-crosshair>
		<cropper-handle action="move" theme-color="rgba(255, 255, 255, 0.35)"></cropper-handle>
		<cropper-handle action="n-resize"></cropper-handle>
		<cropper-handle action="e-resize"></cropper-handle>
		<cropper-handle action="s-resize"></cropper-handle>
		<cropper-handle action="w-resize"></cropper-handle>
		<cropper-handle action="ne-resize"></cropper-handle>
		<cropper-handle action="nw-resize"></cropper-handle>
		<cropper-handle action="se-resize"></cropper-handle>
		<cropper-handle action="sw-resize"></cropper-handle>
	</cropper-selection>
</cropper-canvas>`;

export function createImageCropper(image: HTMLImageElement, aspectRatio: number): Cropper {
	const cropper = new Cropper(image, { template });
	const selection = cropper.getCropperSelection();
	if (selection) {
		selection.aspectRatio = aspectRatio;
		selection.initialAspectRatio = aspectRatio;
		selection.outlined = true;
	}
	return cropper;
}
