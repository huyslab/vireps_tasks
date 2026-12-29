/**
 * A button whose action cannot be taken back: the first tap asks for a second one, and the
 * button ignores taps for a second after it, so a double tap never confirms by accident.
 */
const SECOND_TAP_DELAY_MS = 1000;

/**
 * @param {HTMLButtonElement} button
 * @param {string} prompt - The button's text once tapped, asking for the second tap.
 * @param {() => void} onConfirm - Runs on the second tap.
 * @returns {() => void} Puts the button back as it was before the first tap.
 */
function confirmWithSecondTap(button, prompt, onConfirm) {
    const label = button.textContent;
    let armed = false;
    let timer = null;
    button.addEventListener('click', () => {
        if (armed) {
            onConfirm();
            return;
        }
        armed = true;
        button.textContent = prompt;
        button.disabled = true;
        timer = setTimeout(() => { button.disabled = false; }, SECOND_TAP_DELAY_MS);
    });
    return () => {
        clearTimeout(timer);
        armed = false;
        button.disabled = false;
        button.textContent = label;
    };
}

export { confirmWithSecondTap };
