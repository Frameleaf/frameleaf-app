<script lang="ts">
  // Fixture modal embedding private HTML in an iframe through the shared modal manager
  // so session-lock tests can verify that locking clears active private previews.
  import { Modal, ModalBody } from '@frameleaf/ui';

  type Props = {
    html: string;
    onClose: () => void;
  };

  const { html, onClose }: Props = $props();
</script>

<Modal title="Private preview" {onClose} size="giant">
  <ModalBody>
    <iframe title="Private preview" srcdoc={html}></iframe>
  </ModalBody>
</Modal>
