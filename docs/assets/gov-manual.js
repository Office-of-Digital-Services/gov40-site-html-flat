// Accessibility fixes
 jQuery(document).ready(function () {
setTimeout(function(){
  jQuery("#mep_0").removeAttr("tabindex");

$("#twitter-widget-0").removeAttr("frameborder");
$("#twitter-widget-0").removeAttr("allowtransparency");
$("#twitter-widget-0").removeAttr("scrolling");
$("#rufous-sandbox").removeAttr("frameborder");
$("#rufous-sandbox").removeAttr("allowtransparency");
$("#rufous-sandbox").removeAttr("scrolling");
$('[title="Twitter settings iframe"]').removeAttr("frameborder");
$('[title="Twitter settings iframe"]').removeAttr("allowtransparency");
$('[title="Twitter settings iframe"]').removeAttr("scrolling");
  })
})