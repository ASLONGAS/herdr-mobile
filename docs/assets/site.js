(() => {
  // 1. Copy-to-clipboard with crisp feedback
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-copy');
      if (!text) return;
      const orig = btn.textContent;
      const doneLabel = btn.getAttribute('data-copied') || 'Copied';
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      btn.textContent = doneLabel;
      btn.classList.add('copied');
      window.setTimeout(() => {
        btn.textContent = orig;
        btn.classList.remove('copied');
      }, 1800);
    });
  });

  // 2. Interactive iOS Feature Spotlight Switcher
  const spotlightImg = document.getElementById('spotlight-img');
  const tabs = Array.from(document.querySelectorAll('.spotlight-tab'));
  if (spotlightImg && tabs.length > 0) {
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const nextSrc = tab.getAttribute('data-src');
        const nextAlt = tab.getAttribute('data-alt') || '';
        if (!nextSrc || spotlightImg.getAttribute('src') === nextSrc) return;
        tabs.forEach((t) => {
          t.classList.toggle('active', t === tab);
          t.setAttribute('aria-selected', t === tab ? 'true' : 'false');
        });
        spotlightImg.classList.add('is-swapping');
        window.setTimeout(() => {
          spotlightImg.setAttribute('src', nextSrc);
          spotlightImg.setAttribute('alt', nextAlt);
          spotlightImg.classList.remove('is-swapping');
        }, 160);
      });
    });
  }

  // 3. Full-screen Screenshot Lightbox
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  const closeLightbox = () => {
    if (!lightbox) return;
    lightbox.classList.remove('open');
    document.body.style.overflow = '';
  };

  if (lightbox && lightboxImg) {
    document.querySelectorAll('[data-zoom]').forEach((el) => {
      el.addEventListener('click', () => {
        const img = el.tagName === 'IMG' ? el : el.querySelector('img');
        if (!img) return;
        lightboxImg.setAttribute('src', img.getAttribute('src') || '');
        lightboxImg.setAttribute('alt', img.getAttribute('alt') || '');
        lightbox.classList.add('open');
        document.body.style.overflow = 'hidden';
      });
    });

    lightbox.addEventListener('click', (e) => {
      if (e.target === lightbox || e.target.closest('.lightbox-close')) {
        closeLightbox();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeLightbox();
    });
  }

  // 4. Scroll-reveal Choreography
  const revealEls = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window && revealEls.length > 0) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('in');
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -32px 0px' }
    );
    revealEls.forEach((el) => io.observe(el));
  } else {
    revealEls.forEach((el) => el.classList.add('in'));
  }

  // 5. Remember explicit language switch
  document.querySelectorAll('.lang-pill a').forEach((link) => {
    link.addEventListener('click', () => {
      const lang = link.getAttribute('data-lang');
      if (lang) {
        try {
          localStorage.setItem('herdr-site-lang', lang);
        } catch {}
      }
    });
  });
})();
