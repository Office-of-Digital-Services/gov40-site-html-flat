// Get Page title and Regex Title
var titleText = $('title').text(); 
var injectTitle = titleText.match(/\b(?!Category|Tag|Month)(?!\:\s)(.*)(?=\s\|)/gi); 
var injectActive = window.location.href.match(/https:\/\/(.*\.gov)\/((.*?)\/){2}/gi); 

// Inject Title on Category, Tag, Date pages
if (injectTitle != null) {
$("body[class*='archive category'] #et-main-area, body[class*='archive tag'] #et-main-area, body[class*='archive date'] #et-main-area, body[class*='archive paged category'] #et-main-area, body[class*='archive paged tag'] #et-main-area, body[class*='archive paged date']").prepend('<div class="category-title"><p><a class="arrow-left-orange" href="/newsroom/"><span class="push-txt-rt">News</span></a></p><h1>' + injectTitle[0] + '</h1></div>');
}

// Active Sidebar on Categories
// Active Sidebar on Tags
if (injectActive != null) {
$('aside#caweb-sidebar li a[href="' + injectActive[0] + '"]').addClass("active-sidebar");
$('aside#caweb-sidebar p.wp-block-tag-cloud a[href="' + injectActive[0] + '"]').addClass("active-sidebar");
}

// Previous Next
$('div.pagination.clearfix div.alignleft a').text('Previous');
$('div.pagination.clearfix div.alignright a').text('Next');