document.querySelectorAll('[data-copy]').forEach((button) => {
  button.addEventListener('click', async () => {
    const value = document.getElementById(button.dataset.copy)?.textContent?.trim();
    if (!value) return;
    await navigator.clipboard.writeText(value);
    const previous = button.textContent;
    button.textContent = 'Скопировано';
    window.setTimeout(() => { button.textContent = previous; }, 1600);
  });
});
