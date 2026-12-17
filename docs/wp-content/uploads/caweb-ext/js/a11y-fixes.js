// Add alt text to PDF file
document.addEventListener("DOMContentLoaded", function () {
  const homelessFactSheet = document.querySelector('article#post-95883 img');
  if (homelessFactSheet) {
    homelessFactSheet.setAttribute('aria-label', 'Homeless fact sheet');
    homelessFactSheet.setAttribute('alt', 'Homeless fact sheet');
  }
});

// If no alt tag for image, add alt = ""
document.addEventListener("DOMContentLoaded", function () {
  const images = document.querySelectorAll("img");

  images.forEach(img => {
    if (img && !img.alt) {
      img.alt = "";
    }
  });

});

// Use caption text, if available, as image alt text
document.addEventListener("DOMContentLoaded", function () {
  // Select all figure elements that contain images and captions
  const figures = document.querySelectorAll("div.wp-caption");

  figures.forEach(figure => {
    const img = figure.querySelector("img");
    const caption = figure.querySelector(".wp-caption-text");

    if (img && caption && !img.alt) {
      img.alt = caption.textContent.trim();
    }
  });
});

// Add title to hidden Google translate iframe
document.addEventListener("DOMContentLoaded", function () {
  const iframe = document.querySelector('iframe[name="votingFrame"]');
  if (iframe) {
    iframe.setAttribute('title', 'Google Translate Vote');
  }
});
