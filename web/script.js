// Fade-in animation

const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
        if (entry.isIntersecting) {
            entry.target.classList.add("show");
        }
    });
}, {
    threshold: 0.2
});

document.querySelectorAll(".card, .step, .faq-item").forEach(el => {
    el.classList.add("hidden");
    observer.observe(el);
});

const style = document.createElement("style");

style.textContent = `
.hidden{
opacity:0;
transform:translateY(40px);
transition:.8s;
}
.show{
opacity:1;
transform:translateY(0);
}
`;

document.head.appendChild(style);