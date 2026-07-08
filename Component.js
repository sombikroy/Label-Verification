sap.ui.define([
	"sap/dm/dme/podfoundation/component/production/ProductionUIComponent",
	"sap/ui/Device"
], function (ProductionUIComponent, Device) {
	"use strict";

	return ProductionUIComponent.extend("sb.custom.plugins.labelverification.Component", {
		metadata: {
			manifest: "json"
		}
	});
});